// The starts aspect over real DO SQL, with a scripted engine: what a session's start reads from the
// repository at the default branch's tip (its transcript setting, a role's guide, a devcontainer.json).
import { actOf } from "./fixtures/acts.ts";
import type { CodeAction, CodeConfig, Granted } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { pathGate } from "../src/repo/path-gate.ts";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import * as RefsOps from "../src/refs/refs-ops.ts";
import type { Answer as CanAnswer } from "../src/repo/can.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import type * as Repo from "../src/repo/repo.ts";
import * as StartsConfig from "../src/starts/starts-config.ts";
import * as StartsDevcontainer from "../src/starts/starts-devcontainer.ts";
import * as StartsGuide from "../src/starts/starts-guide.ts";
import { routeStarts } from "../src/starts/starts-http.ts";
import { STARTS_ROUTES } from "../src/starts/starts-routes.ts";
import { applyDirectory } from "./directory.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { declared, rowsIn } from "./rows-of.ts";
import { OWNER, T0, withCollab } from "./fixtures/collab-world.ts";

const ZERO = "0".repeat(40);
const A = "a".repeat(40);

/** Move main to `oid` through RefsOps' one door, as a push does. */
function push(
  access: Repo.ContextAccess,
  old: string,
  oid: string,
  at: number,
  name = "refs/heads/main",
): void {
  access.context.storage.transactionSync(() =>
    RefsOps.apply(
      access,
      [{ name, old, new: oid }],
      { act: actOf(1), reason: "push", session: null },
      at,
      true,
    ),
  );
}

/** An engine whose `.githost/config` is `config` at every commit (null: none), recording each call. */
function configured(
  access: Repo.ContextAccess,
  config: CodeConfig | null,
  calls: string[],
): Repo.ContextAccess {
  const engine: Engine.Port = {
    ...noEngine,
    code<T>(_g: Granted, action: CodeAction, params: Engine.Params) {
      calls.push(action + " " + String((params as { commit?: string }).commit));
      if (action !== "config")
        return Promise.reject(new Error("unexpected " + action));
      return Promise.resolve({
        ok: true,
        value: { config },
      } as Engine.Answer<T>);
    },
  };
  return {
    ...access,
    context: { ...access.context, ports: { ...access.context.ports, engine } },
  };
}

/** can()'s answer for account 1, as the route gives the reads. */
const READER: CanAnswer = {
  role: "read",
  inside: true,
  subject: {
    accountId: 1,
    ownerId: null,
    login: null,
    kind: "user",
    chain: [],
    app: null,
    via: null,
    viaApp: null,
  },
  pushes: false,
  withheld: [],
  lacks: [],
  through: null,
  byOrg: false,
  bypass: null,
  past: [],
  skipped: [],
  act: actOf(1),
  teams: [],
  on: () => null,
  refs: [],
  paths: pathGate([]),
};

describe("how sessions' transcripts are kept (GET /starts/transcripts)", () => {
  const days = (keys: Record<string, unknown>): number | null =>
    StartsConfig.transcriptDaysOf({ keys, warnings: [] });

  it("off is none, whatever the days; days are whole and at most ten years, as the parse's strings; else the default", () => {
    for (const off of ["off", "Off", "false"])
      expect(days({ transcripts: off, transcripts_days: "30" })).toBe(0);
    expect(days({ transcripts_days: "30" })).toBe(30);
    expect(days({ transcripts_days: "99999" })).toBe(3650);
    for (const keys of [
      {},
      { transcripts: "keep" },
      { transcripts: "none" },
      { transcripts: ["off"] },
      { transcripts_days: "0" },
      { transcripts_days: "-1" },
      { transcripts_days: "1.5" },
      { transcripts_days: "7d" },
    ])
      expect(days(keys), JSON.stringify(keys)).toBeNull();
    expect(StartsConfig.transcriptDaysOf({ error: "line 1" })).toBeNull();
  });

  /** Where the agent that starts has `role`, as the Tenant says. */
  const withRole = (
    read: Repo.ContextAccess,
    role: "read" | null,
    visibility: "private" | "public" = "private",
    cappedBy: Reach.CappedBy | null = null,
  ): Repo.ContextAccess => {
    const { context } = read;
    const { ports } = context;
    return {
      ...read,
      context: {
        ...context,
        entity: { ...context.entity, visibility },
        ports: {
          ...ports,
          tenant: {
            ...ports.tenant,
            role: () =>
              Promise.resolve({
                role,
                inside: true,
                epoch: 1,
                refs: [],
                paths: [],
                countsAs: null,
                named: false,
                blocked: false,
                cappedBy,
                version: null,
                ended: false,
                stopped: null,
                teams: [],
                shutOut: false,
                org: false,
              }),
          },
        },
      },
    };
  };

  it("reads .githost/config at the default branch's tip when asked, in one engine call, and none before a commit", async () => {
    const asked = (config: CodeConfig | null, pushed: boolean) =>
      withCollab(async (plain) => {
        const calls: string[] = [];
        if (pushed) push(plain, ZERO, A, T0);
        const access: Repo.ContextAccess = {
          ...withRole(configured(plain, config, calls), "read"),
          claims: {
            kind: "service",
            purpose: "session",
            acting: { kind: "for", id: 1 },
          },
          iss: "auth",
        };
        const r = await routeStarts(access, {
          request: new Request("https://repo/starts/transcripts?owner=11"),
          url: new URL("https://repo/starts/transcripts?owner=11"),
        } as Parameters<typeof routeStarts>[1]);
        return { body: await r.json(), calls };
      });
    expect(await asked(null, false)).toEqual({
      body: { opens: true, days: null, error: null },
      calls: [],
    });
    expect(
      await asked({ keys: { transcripts_days: "7" }, warnings: [] }, true),
    ).toEqual({
      body: { opens: true, days: 7, error: null },
      calls: ["config " + A],
    });
    expect(await asked({ error: "line 2: x" }, true)).toEqual({
      body: { opens: true, days: null, error: "line 2: x" },
      calls: ["config " + A],
    });
  });

  it("says that an agent with no role in a private repository can't open it, and nothing else (githost#1002)", async () => {
    const asked = (
      role: "read" | null,
      visibility: "private" | "public" = "private",
      owner = 11,
      cappedBy: Reach.CappedBy | null = null,
    ) =>
      withCollab(async (plain) => {
        const calls: string[] = [];
        push(plain, ZERO, A, T0);
        const read = configured(
          plain,
          { keys: { transcripts_days: "7" }, warnings: [] },
          calls,
        );
        const access: Repo.ContextAccess = {
          ...withRole(read, role, visibility, cappedBy),
          claims: {
            kind: "service",
            purpose: "session",
            acting: { kind: "for", id: 44 },
          },
          iss: "auth",
        };
        const url = new URL(
          `https://repo/starts/transcripts?owner=${String(owner)}&chain=${String(owner)}`,
        );
        const r = await routeStarts(access, {
          request: new Request(url),
          url,
        } as Parameters<typeof routeStarts>[1]);
        return { body: await r.json(), calls };
      });
    expect(await asked(null)).toEqual({
      body: { opens: false, days: null, error: null },
      calls: [],
    });
    // Its own role is nothing while the person it works for has none here.
    expect(
      await asked(null, "private", 11, {
        accountId: 11,
        login: "mona",
        role: null,
      }),
    ).toEqual({
      body: { opens: false, days: null, error: null },
      calls: [],
    });
    // Anybody can read a public one.
    for (const said of [await asked("read"), await asked(null, "public")])
      expect(said).toEqual({
        body: { opens: true, days: 7, error: null },
        calls: ["config " + A],
      });
    // How it keeps transcripts is for its owner's own agents.
    expect(await asked("read", "private", 22)).toEqual({
      body: { opens: true, days: null, error: null },
      calls: [],
    });
  });
});

describe("a role's guide (GET /starts/guide)", () => {
  it("is checked before any role's file is read: a role's name, a branch with commits, and the config there (GET /starts/guide/check)", async () => {
    const said = async (f: () => Promise<void>): Promise<string> => {
      try {
        await f();
        return "ok";
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };
    const out = await withCollab(async (plain) => {
      const calls: string[] = [];
      const fine = configured(plain, null, calls);
      const empty = await said(() =>
        StartsGuide.checkGuide(fine, READER, "lead"),
      );
      push(plain, ZERO, A, T0);
      const broken = configured(plain, { error: "line 1: x" }, calls);
      return {
        empty,
        named: await said(() => StartsGuide.checkGuide(fine, READER, "lead")),
        bad: await said(() => StartsGuide.checkGuide(fine, READER, "../lead")),
        broken: await said(() =>
          StartsGuide.checkGuide(broken, READER, "lead"),
        ),
        calls,
      };
    });
    expect(out).toEqual({
      empty: "its repository has no commits yet",
      named: "ok",
      bad: "role: a file's name in the roles folder",
      broken: ".githost/config doesn't parse: line 1: x",
      calls: ["config " + A, "config " + A],
    });
  });

  it("lists the roles a start could name, each as a start would read it (GET /starts/roles)", async () => {
    const files: Readonly<Record<string, string | null>> = {
      "program-lead.md": "# Lead\n",
      "worker.md": "---\nmodel: claude-sonnet-5-5\neffort: high\n---\n# Work\n",
      "broken.md": "---\neffort: very high\n---\n",
      "huge.md": null,
      "README.md": "# What's here\n",
      "notes.txt": "x",
      "a b.md": "x",
    };
    const calls: string[] = [];
    const holding = (
      access: Repo.ContextAccess,
      there: boolean,
      config: CodeConfig | null = null,
    ): Repo.ContextAccess => {
      const engine: Engine.Port = {
        ...noEngine,
        code<T>(_g: Granted, action: CodeAction, params: Engine.Params) {
          calls.push(action);
          const p = params as { paths?: string[] };
          return Promise.resolve(
            (action === "config"
              ? { ok: true, value: { config } }
              : action === "tree"
                ? there
                  ? {
                      ok: true,
                      value: {
                        entries: [
                          ...Object.keys(files).map((name) => ({
                            name,
                            path: "roles/" + name,
                            type: "blob",
                          })),
                          {
                            name: "old.md",
                            path: "roles/old.md",
                            type: "tree",
                          },
                        ],
                        truncated: false,
                      },
                    }
                  : { ok: false, status: 404, message: "directory not found" }
                : {
                    ok: true,
                    value: {
                      files: (p.paths ?? []).map((path) => ({
                        path,
                        oid: "e".repeat(40),
                        text: files[path.slice("roles/".length)] ?? null,
                      })),
                    },
                  }) as Engine.Answer<T>,
          );
        },
      };
      return {
        ...access,
        context: {
          ...access.context,
          ports: { ...access.context.ports, engine },
        },
      };
    };
    const out = await withCollab(async (access) => {
      const list = (there: boolean) =>
        StartsGuide.roles(holding(access, there), READER);
      const empty = await list(true);
      push(access, ZERO, A, T0);
      const none = await list(false);
      const listed = await list(true);
      const listing = calls.length;
      // One role's file by itself, as a program's start asks once its files are merged (program#493): past 50 roles too.
      const wrong = async (role: string, config: CodeConfig | null = null) =>
        StartsGuide.wrongWith(holding(access, true, config), READER, role);
      const one = {
        fine: await wrong("program-lead"),
        gone: await wrong("project-lead"),
        broken: await wrong("broken"),
        config: await wrong("program-lead", { error: "line 1: x" }),
      };
      calls.splice(listing);
      let broken = "";
      try {
        await StartsGuide.roles(
          holding(access, true, { error: "line 1: x" }),
          READER,
        );
      } catch (error) {
        broken = error instanceof HttpError ? error.message : String(error);
      }
      return { empty, none, listed, broken, one };
    });
    expect(out.empty).toEqual({
      folder: "roles",
      commit: null,
      roles: [],
      more: false,
    });
    expect(out.none).toMatchObject({ commit: A, roles: [] });
    expect(out.broken).toBe(".githost/config doesn't parse: line 1: x");
    expect(out.one).toEqual({
      fine: null,
      gone: "there's no roles/project-lead.md on main",
      broken: expect.stringContaining("isn't a level") as string,
      config: ".githost/config doesn't parse: line 1: x",
    });
    const role = (name: string, rest: object = {}) => ({
      role: name,
      path: "roles/" + name + ".md",
      model: null,
      effort: null,
      wrong: null,
      ...rest,
    });
    expect(out.listed.roles).toEqual([
      role("broken", {
        wrong: expect.stringContaining(
          'roles/broken.md asks for "very high" effort, which isn\'t a level',
        ) as string,
      }),
      role("huge", {
        wrong: "roles/huge.md isn't text githost can read",
      }),
      role("program-lead"),
      role("worker", { model: "claude-sonnet-5-5", effort: "high" }),
    ]);
    // None before a commit; then the config and the folder, and one more call for any number of roles.
    expect(calls).toEqual([
      "config",
      "tree",
      "config",
      "tree",
      "blobs",
      "config",
    ]);
  });

  it("reads roles: as a plain relative folder, else the convention's", () => {
    const folder = (roles: unknown): string | null =>
      StartsConfig.rolesOf({ keys: { roles }, warnings: [] });
    expect(folder("team")).toBe("team");
    expect(folder("./team/roles/")).toBe("team/roles");
    for (const bad of ["../up", "/abs", "a b", "a/../b", ["team"], undefined])
      expect(folder(bad), String(bad)).toBeNull();
  });

  it("reads the program's AGENTS.md with its imports in place", () => {
    const read = new Map<string, string | null>([
      ["style.md", "Write plainly.\n"],
      ["docs/tests.md", "# Tests\n"],
    ]);
    const lines = StartsGuide.importLines(
      "# Rules\n@style.md\n@docs/tests.md\n",
    );
    expect(StartsGuide.importsOf(lines)).toEqual(["style.md", "docs/tests.md"]);
    expect(StartsGuide.programOf(lines, read)).toBe(
      "# Rules\nWrite plainly.\n# Tests\n",
    );
    // AGENTS.md importing itself isn't read again.
    expect(
      StartsGuide.importsOf(StartsGuide.importLines("@AGENTS.md\n")),
    ).toEqual([]);
  });

  it("imports the first few @paths on their own lines: each once, none in a fence, none outside the repository", () => {
    const paths = StartsGuide.importLines(
      [
        "@a.md",
        "see @b.md",
        "```",
        "@c.md",
        "```",
        "@../d.md",
        "@~/e.md",
        "@./f.md",
        "@g.md",
        "@a.md",
        "@h.md",
        "@i.md",
      ].join("\n"),
    ).flatMap((l) => (l.path === undefined ? [] : [l.path]));
    expect(paths).toEqual(["a.md", "f.md", "g.md", "h.md"]);
  });

  it("reads a program's kit from .githost/settings.json and mcp.json, refusing one that isn't what Claude Code takes", () => {
    expect(StartsGuide.kitOf(null, null)).toBeNull();
    const servers = {
      "cloudflare-docs": {
        type: "http",
        url: "https://docs.mcp.cloudflare.com/mcp",
      },
    };
    expect(
      StartsGuide.kitOf(
        '{"env":{"A":"1"}}',
        JSON.stringify({ mcpServers: servers }),
      ),
    ).toEqual({ settings: { env: { A: "1" } }, mcpServers: servers });
    expect(StartsGuide.kitOf(null, "{}")).toEqual({ mcpServers: {} });
    for (const [settings, mcp, says] of [
      ["{", null, /settings\.json isn't JSON/],
      ["[]", null, /settings\.json is a JSON object/],
      [null, '{"mcpServers":[]}', /mcpServers is an object/],
      [null, '{"mcpServers":{"githost":{}}}', /not githost/],
      [null, '{"mcpServers":{"a b":{}}}', /server's name/],
      [null, '{"mcpServers":{"a":"x"}}', /a is an object/],
      ['{"x":"' + "y".repeat(40_000) + '"}', null, /at most 32 KB/],
    ] as const)
      expect(
        () => StartsGuide.kitOf(settings, mcp),
        String(settings) + String(mcp),
      ).toThrow(says);
  });

  it("takes a role's model and effort from its front matter, which its agents aren't given; one that isn't a word is refused, naming the file", () => {
    const path = "roles/lead.md";
    expect(
      StartsGuide.roleOf(
        path,
        "---\ndescription: Leads\nmodel: claude-opus-5-5\neffort: high\n---\n# Lead\n",
      ),
    ).toEqual({
      text: "# Lead\n",
      runsOn: { model: "claude-opus-5-5", effort: "high" },
    });
    expect(StartsGuide.roleOf(path, "# Lead\n")).toEqual({
      text: "# Lead\n",
      runsOn: { model: null, effort: null },
    });
    expect(() =>
      StartsGuide.roleOf(path, "---\neffort: very high\n---\n"),
    ).toThrow(
      /roles\/lead\.md asks for "very high" effort, which isn't a level\. Change it in the file/,
    );
  });

  it("is cut on a line, never inside a character, with the note saying so", () => {
    const note = "[cut]";
    expect(StartsGuide.capped("short\n", 100, note)).toEqual({
      text: "short\n",
      cut: false,
    });
    const long = StartsGuide.capped("é".repeat(40) + "\nnext", 50, note);
    expect(long.cut).toBe(true);
    expect(new TextEncoder().encode(long.text).length).toBeLessThanOrEqual(50);
    expect(long.text).toMatch(/^é+\n\n\[cut\]$/);
  });
});

describe("a repository's devcontainer.json (GET /starts/unasked)", () => {
  /** An engine holding `files` (path to text; null: too large to read) at every commit, and the calls. */
  const holding = (
    access: Repo.ContextAccess,
    files: Readonly<Record<string, string | null>>,
    calls: string[],
  ): Repo.ContextAccess => {
    const engine: Engine.Port = {
      ...noEngine,
      code<T>(_g: Granted, action: CodeAction, params: Engine.Params) {
        const p = params as { paths?: string[]; path?: string };
        calls.push(action + " " + (p.paths?.join(",") ?? p.path ?? ""));
        if (action === "blobs")
          return Promise.resolve({
            ok: true,
            value: {
              files: (p.paths ?? []).map((path) =>
                path in files
                  ? { path, oid: "e".repeat(40), text: files[path] ?? null }
                  : { path, oid: null },
              ),
            },
          } as Engine.Answer<T>);
        if (action === "tree") {
          const entries = Object.keys(files)
            .filter((f) => f.startsWith(p.path + "/"))
            .map((path) => ({ path, type: "blob" }));
          return Promise.resolve(
            (entries.length === 0
              ? { ok: false, status: 404, message: "directory not found" }
              : {
                  ok: true,
                  value: { entries, truncated: false, total: entries.length },
                }) as Engine.Answer<T>,
          );
        }
        return Promise.reject(new Error("unexpected " + action));
      },
    };
    return {
      ...access,
      context: {
        ...access.context,
        ports: { ...access.context.ports, engine },
      },
    };
  };

  it("reads a codespace's setup at the commit its person saw, withholding nothing", async () => {
    const files = { ".devcontainer.json": '{"postCreateCommand": "b"}' };
    await withCollab(async (plain) => {
      push(plain, ZERO, A, T0);
      const access = holding(plain, files, []);
      const saw = "b".repeat(40);
      const owner = plain.context.entity.tenantId;
      expect(
        await StartsDevcontainer.setup(access, owner, saw, null),
      ).toMatchObject({
        devcontainer: {
          commit: saw,
          recovery: false,
          postCreateCommand: "b",
          unasked: true,
        },
      });
      // Somebody whose repository it isn't said to run it all the same: it runs, and isn't said to be theirs.
      const others = await StartsDevcontainer.setup(access, 1, saw, null);
      expect(others?.devcontainer.recovery).toBe(false);
      expect(others?.devcontainer.unasked).toBeUndefined();
      for (const [commit, path] of [
        ["main", null],
        [saw, ".devcontainer/api/devcontainer.json"],
      ] as const)
        await expect(
          StartsDevcontainer.setup(access, 1, commit, path),
        ).rejects.toMatchObject({ status: 422 });
    });
  });

  const read = async (
    files: Readonly<Record<string, string | null>>,
    path: string | null = null,
  ) =>
    await withCollab(async (plain) => {
      const calls: string[] = [];
      push(plain, ZERO, A, T0);
      const access = holding(plain, files, calls);
      try {
        const got = await StartsDevcontainer.devcontainer(access, 1, path);
        return { got, calls };
      } catch (error) {
        return { got: String(error), calls };
      }
    });

  it("reads .devcontainer/devcontainer.json first, then .devcontainer.json, in one engine call", async () => {
    const both = await read({
      ".devcontainer/devcontainer.json": '{"postCreateCommand": "a"}',
      ".devcontainer.json": '{"postCreateCommand": "b"}',
    });
    expect(both.calls).toEqual([
      "blobs .devcontainer/devcontainer.json,.devcontainer.json",
    ]);
    expect(both.got).toMatchObject({
      devcontainer: {
        path: ".devcontainer/devcontainer.json",
        commit: A,
        postCreateCommand: "a",
      },
    });
    const root = await read({
      ".devcontainer.json": '{"hostRequirements": {"memory": "8gb"}}',
    });
    expect(root.got).toMatchObject({
      devcontainer: { path: ".devcontainer.json" },
      size: "standard-3",
    });
  });

  it("falls back to the first named one, in at most three engine calls, and answers null with none", async () => {
    const named = await read({
      ".devcontainer/web/devcontainer.json": '{"postStartCommand": "w"}',
      ".devcontainer/api/devcontainer.json": '{"postStartCommand": "a"}',
    });
    expect(named.calls).toEqual([
      "blobs .devcontainer/devcontainer.json,.devcontainer.json",
      "tree .devcontainer",
      "blobs .devcontainer/api/devcontainer.json",
    ]);
    expect(named.got).toMatchObject({
      devcontainer: { path: ".devcontainer/api/devcontainer.json" },
    });
    const none = await read({ "README.md": "hi" });
    expect(none.got).toBeNull();
    expect(none.calls).toHaveLength(2);
  });

  it("costs rows of its own a fixed few, and writes none (MECHANISMS §8: a start ≤ 20 R)", async () => {
    // Rows per use: the read's own statements, at its worst layout (a named config: three engine
    // calls). The default branch's ref (1), and each engine call's grant reads the live packs (1 each
    // here: live state, which pack upkeep bounds, never history). The request's per-wake floor is the
    // route's, counted by the rows suite; this holds what the read adds to a start.
    const rows = await withCollab(async (plain) => {
      push(plain, ZERO, A, T0);
      const cursors: { rowsRead: number; rowsWritten: number }[] = [];
      const sql = plain.context.sql;
      const counted = new Proxy(sql, {
        get(target, key, receiver) {
          if (key !== "exec")
            return Reflect.get(target, key, receiver) as unknown;
          return (...args: Parameters<typeof sql.exec>) => {
            const cursor = target.exec(...args);
            cursors.push(cursor);
            return cursor;
          };
        },
      });
      const access = holding(
        { ...plain, context: { ...plain.context, sql: counted } },
        { ".devcontainer/api/devcontainer.json": "{}" },
        [],
      );
      await StartsDevcontainer.devcontainer(access, 1, null);
      return {
        read: cursors.reduce((s, c) => s + c.rowsRead, 0),
        written: cursors.reduce((s, c) => s + c.rowsWritten, 0),
      };
    });
    expect(rows.read).toBeLessThanOrEqual(4);
    expect(rows.written).toBe(0);
  });

  it("reads a path asked for, refusing one Codespaces wouldn't read or that isn't there", async () => {
    const files = {
      ".devcontainer/devcontainer.json": "{}",
      ".devcontainer/py/devcontainer.json": '{"postCreateCommand": "p"}',
    };
    expect(
      (await read(files, ".devcontainer/py/devcontainer.json")).got,
    ).toMatchObject({ devcontainer: { postCreateCommand: "p" } });
    expect((await read(files, "src/devcontainer.json")).got).toContain("path:");
    expect((await read(files, ".devcontainer.json")).got).toContain(
      "there's no .devcontainer.json",
    );
  });

  /** Read for an agent of `ownerId`, whom the Tenant gives `role` here, in a private repository. */
  const readFor = async (
    ownerId: number,
    role: "read" | "write" | null,
    parentId: number | null = null,
    chain: readonly number[] = [],
    /** The organizations its owner is in; and whose each repository above a fork is, none once it's gone. */
    world: {
      readonly orgs?: readonly number[];
      readonly tenants?: Readonly<Record<number, number>>;
      readonly root?: number;
      readonly down?: true;
      /** The agent that made this one, and whether it's still its own. */
      readonly made?: { readonly by: number; readonly own: boolean };
      /** What it holds, in place of a devcontainer.json that asks for something. */
      readonly files?: Readonly<Record<string, string>>;
      /** For a session in its person's codespace. */
      readonly inCodespace?: true;
    } = {},
  ) =>
    await withCollab(async (plain) => {
      await applyDirectory(env.directory);
      await env.directory
        .prepare("DELETE FROM repo_tenants WHERE id IN (7, 8)")
        .run();
      for (const [id, tenant] of Object.entries(world.tenants ?? {}))
        await env.directory
          .prepare("INSERT INTO repo_tenants (id, tenant) VALUES (?, ?)")
          .bind(Number(id), tenant)
          .run();
      if (world.root !== undefined)
        plain.context.sql.exec(
          "INSERT INTO fork_network (one, network_id) VALUES (1, ?)",
          world.root,
        );
      const calls: string[] = [];
      const chains: (readonly number[])[] = [];
      push(plain, ZERO, A, T0);
      const text =
        '{"postCreateCommand": "make", "containerEnv": {"A": "1"}, "hostRequirements": {"cpus": 4}}';
      const held = holding(
        plain,
        world.files ?? { ".devcontainer.json": text },
        calls,
      );
      const access: Repo.ContextAccess = {
        ...held,
        context: {
          ...held.context,
          entity: {
            ...held.context.entity,
            visibility: "private",
            parentId,
            madeBy: world.made?.by ?? null,
          },
          ports: {
            ...held.context.ports,
            tenant: {
              ...held.context.ports.tenant,
              hasMember: (orgId, id) =>
                world.down === true
                  ? Promise.reject(new Error("tenant unreachable"))
                  : Promise.resolve(
                      id === ownerId && (world.orgs ?? []).includes(orgId),
                    ),
              madeBy: () =>
                Promise.resolve(
                  world.made === undefined
                    ? null
                    : {
                        agentId: world.made.by,
                        own: world.made.own,
                        mayDelete: false,
                      },
                ),
              role: (_tenantId, q) => {
                chains.push(q.chain);
                return Promise.resolve({
                  role,
                  inside: role !== null,
                  epoch: 1,
                  refs: [],
                  paths: [],
                  countsAs: null,
                  named: false,
                  blocked: false,
                  cappedBy: null,
                  version: null,
                  ended: false,
                  stopped: null,
                  teams: [],
                  shutOut: false,
                  org: false,
                });
              },
              standing: (_home, accountId) =>
                Promise.resolve({
                  accountId,
                  version: 0,
                  ended: false,
                  stopped: null,
                  stoppedBy: null,
                  resumedAt: null,
                  retiredAt: null,
                }),
            },
          },
        },
      };
      try {
        const unasked = await StartsDevcontainer.runsUnasked(
          access,
          { accountId: 44, ownerId },
          chain,
          null,
          world.inCodespace === true,
        );
        return {
          got: unasked.devcontainer,
          stranger: unasked.stranger,
          calls,
          chains,
        };
      } catch (error) {
        return {
          got: error instanceof HttpError ? error.status : String(error),
          stranger: undefined,
          calls,
          chains,
        };
      }
    });

  it("is applied for an agent whose owner owns the repository", async () => {
    expect((await readFor(OWNER, "read")).got).toMatchObject({
      devcontainer: {
        recovery: false,
        postCreateCommand: "make",
        unasked: true,
      },
      size: "standard-4",
    });
  });

  // Somebody whose organization, or whose own account, isn't the repository's.
  const PERSON = OWNER + 1;
  const FRIEND = OWNER + 2;

  it.each([
    ["in an organization's its owner is in", null, { orgs: [OWNER] }],
    [
      "in its owner's fork of their own",
      7,
      { orgs: [OWNER], tenants: { 7: PERSON }, root: 7 },
    ],
    [
      "in a fork whose parent and first original are its owner's organizations'",
      7,
      { orgs: [OWNER, 50, 51], tenants: { 7: 50, 8: 51 }, root: 8 },
    ],
  ] as const)("is applied %s", async (_where, parentId, world) => {
    expect(
      (await readFor(PERSON, "read", parentId, [], world)).got,
    ).toMatchObject({
      devcontainer: { recovery: false, postCreateCommand: "make" },
      size: "standard-4",
    });
  });

  it.each([
    ["somebody else's, even with write there", null, {}],
    ["one whose organization only invited its owner", null, { orgs: [] }],
    [
      "a fork of somebody else's",
      7,
      { orgs: [OWNER], tenants: { 7: FRIEND }, root: 7 },
    ],
    [
      "a fork whose first original is somebody else's",
      7,
      { orgs: [OWNER], tenants: { 7: PERSON, 8: FRIEND }, root: 8 },
    ],
    // Gone for good, so nobody says whose its files were: it isn't left out, which would say they're the owner's.
    [
      "a fork whose parent is gone",
      7,
      { orgs: [OWNER], tenants: { 8: PERSON }, root: 8 },
    ],
    [
      "a fork whose first original is gone",
      7,
      { orgs: [OWNER], tenants: { 7: PERSON }, root: 8 },
    ],
  ] as const)(
    "is withheld in %s: no command, environment, size or image",
    async (_who, parentId, world) => {
      const { got, stranger } = await readFor(
        PERSON,
        "write",
        parentId,
        [],
        world,
      );
      expect(stranger).toBe(parentId === null ? "other" : "fork");
      expect(got).toEqual({
        devcontainer: {
          path: ".devcontainer.json",
          commit: A,
          hash: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
          recovery: true,
          containerEnv: {},
          remoteEnv: {},
          features: {},
          waitFor: "updateContentCommand",
          notes: [
            expect.stringContaining(
              parentId === null
                ? "this repository is somebody else's"
                : "is a fork of somebody else's",
            ) as string,
          ],
        },
      });
    },
  );

  it("says whose the files are with no devcontainer.json too, for its Claude Code settings (#942)", async () => {
    const of = async (person: number) => {
      const { got, stranger } = await readFor(person, "write", null, [], {
        files: {},
      });
      return { got, stranger };
    };
    expect(await of(OWNER)).toEqual({ got: null, stranger: null });
    expect(await of(PERSON)).toEqual({ got: null, stranger: "other" });
  });

  it("fails, and says neither, while an organization doesn't answer", async () => {
    const { got } = await readFor(PERSON, "write", null, [], { down: true });
    expect(got).toBe("Error: tenant unreachable");
  });

  it("is read at the default branch's tip, whatever other branches and pull requests hold", async () => {
    await withCollab(async (plain) => {
      push(plain, ZERO, A, T0);
      const theirs = "c".repeat(40);
      for (const name of ["refs/heads/feature", "refs/pull/3/head"])
        plain.context.sql.exec(
          "INSERT INTO refs (name, oid) VALUES (?, ?)",
          name,
          theirs,
        );
      const access = holding(plain, { ".devcontainer.json": "{}" }, []);
      expect(
        await StartsDevcontainer.devcontainer(access, 1, null),
      ).toMatchObject({ devcontainer: { commit: A } });
    });
  });

  it("is withheld where another agent made the repository and no person has given a role there (#883)", async () => {
    const got = async (by: number, own: boolean, chain: readonly number[]) =>
      (await readFor(OWNER, "write", null, chain, { made: { by, own } })).got;
    expect(await got(7, true, [])).toMatchObject({
      devcontainer: {
        recovery: true,
        notes: [expect.stringContaining("another agent made this repository")],
      },
    });
    const applied = { devcontainer: { postCreateCommand: "make" } };
    // Once a person has, for its maker itself, and for one below its maker.
    expect(await got(7, false, [])).toMatchObject(applied);
    expect(await got(44, true, [])).toMatchObject(applied);
    expect(await got(7, true, [7, 8])).toMatchObject(applied);
  });

  it("is nobody's yes in a person's codespace while it's an agent's own, whoever starts there (#1034)", async () => {
    const whose = async (by: number, own: boolean, chain: readonly number[]) =>
      (
        await readFor(OWNER, "write", null, chain, {
          made: { by, own },
          inCodespace: true,
        })
      ).stranger;
    expect(await whose(44, true, [])).toBe("agent");
    expect(await whose(7, true, [7, 8])).toBe("agent");
    expect(await whose(44, false, [])).toBeNull();
  });

  it("asks the Tenant for the agent with its chain, so an organization's own agent is judged as its seal would be", async () => {
    const { got, chains } = await readFor(OWNER, "read", null, [7, 8]);
    expect(got).toMatchObject({ devcontainer: { postCreateCommand: "make" } });
    expect(chains).toEqual([[7, 8]]);
  });

  it("isn't read at all for an agent that can't read the repository", async () => {
    // The agent of another owner, with no role: the repository is private, so it isn't there for it.
    const { got, calls } = await readFor(OWNER + 1, null);
    expect(got).toBe(404);
    expect(calls).toEqual([]);
  });

  it("starts a broken or unreadable file as a recovery, saying why", async () => {
    const broken = await read({ ".devcontainer.json": "{ nope" });
    expect(broken.got).toMatchObject({ devcontainer: { recovery: true } });
    const large = await read({ ".devcontainer.json": null });
    expect(large.got).toMatchObject({ devcontainer: { recovery: true } });
  });
});

// The four routes auth reads as it starts a session, measured through their dispatch at two sizes: a
// repository with one branch, and one with 300. Each reads the default branch's ref, can() once (twice
// for a devcontainer, the starter's and the agent's), and each engine call's grant reads the live packs,
// which pack upkeep bounds; none writes (#220).
describe("rows a start's reads cost (#220)", () => {
  const FILES: Readonly<Record<string, string>> = {
    "roles/worker.md": "# Work\n",
    "AGENTS.md": "# Here\n",
    ".devcontainer/devcontainer.json":
      '{"image":"mcr.microsoft.com/devcontainers/base"}',
  };
  const scripted = (access: Repo.ContextAccess): Repo.ContextAccess => {
    const engine: Engine.Port = {
      ...noEngine,
      code<T>(_g: Granted, action: CodeAction, params: Engine.Params) {
        const p = params as { paths?: string[]; path?: string };
        if (action === "config")
          return Promise.resolve({
            ok: true,
            value: { config: null },
          } as Engine.Answer<T>);
        if (action === "tree")
          return Promise.resolve({
            ok: true,
            value: {
              entries: Object.keys(FILES)
                .filter((f) => f.startsWith((p.path ?? "") + "/"))
                .map((path) => ({
                  name: path.split("/").at(-1),
                  path,
                  type: "blob",
                })),
              truncated: false,
            },
          } as Engine.Answer<T>);
        return Promise.resolve({
          ok: true,
          value: {
            files: (p.paths ?? []).map((path) =>
              path in FILES
                ? { path, oid: "e".repeat(40), text: FILES[path] ?? null }
                : { path, oid: null },
            ),
          },
        } as Engine.Answer<T>);
      },
    };
    return {
      ...access,
      context: {
        ...access.context,
        ports: {
          ...access.context.ports,
          engine,
          // The owner, as the Tenant answers for a person who administers the repository.
          tenant: {
            ...access.context.ports.tenant,
            role: () =>
              Promise.resolve({
                role: "admin" as const,
                inside: true,
                epoch: 1,
                refs: [],
                paths: [],
                countsAs: null,
                named: false,
                blocked: false,
                cappedBy: null,
                version: null,
                ended: false,
                stopped: null,
                teams: [],
                shutOut: false,
                org: false,
              }),
          },
        },
      },
      claims: {
        kind: "service",
        purpose: "session",
        acting: { kind: "for", id: OWNER },
      },
      iss: "auth",
    };
  };
  const PATHS = [
    "/starts/transcripts?owner=" + String(OWNER) + "&chain=",
    "/starts/guide?role=worker&owner=" + String(OWNER),
    "/starts/guide/check?role=worker",
    "/starts/unasked?owner=" + String(OWNER) + "&chain=",
  ];
  const measured = (branches: number) =>
    withCollab(async (plain) => {
      push(plain, ZERO, A, T0);
      for (let i = 0; i < branches; i++)
        push(plain, ZERO, A, T0, "refs/heads/b" + String(i));
      const access = scripted(plain);
      const out: Record<
        string,
        { read: number; written: number; status: number }
      > = {};
      for (const path of PATHS) {
        let status = 0;
        const used = await rowsIn(plain.context.sql, async () => {
          const url = new URL("https://repo" + path);
          status = (
            await routeStarts(access, {
              request: new Request(url),
              url,
            } as Parameters<typeof routeStarts>[1])
          ).status;
        });
        out[path.split("?")[0] ?? path] = { ...used, status };
      }
      return out;
    });

  it("reads a fixed few rows, writes none, and costs no more beside many branches", async () => {
    const few = await measured(0);
    const many = await measured(300);
    for (const [path, f] of Object.entries(few)) {
      const m = many[path];
      console.log(`${path}: ${JSON.stringify(f)} ${JSON.stringify(m)}`);
      const rows = declared(STARTS_ROUTES, "GET", path);
      expect(f.status, path).toBeLessThan(300);
      expect(m?.status, path).toBeLessThan(300);
      expect(m?.read ?? Infinity, path).toBeLessThanOrEqual(rows.read);
      expect(m?.written ?? Infinity, path).toBeLessThanOrEqual(rows.written);
      expect(m?.read, path).toBe(f.read);
    }
  });
});
