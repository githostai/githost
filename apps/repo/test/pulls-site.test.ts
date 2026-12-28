// Whether a pull request changes a website that nothing on githost puts online (pulls-site.ts, githost#1111): said for a
// page in the branch's own measure, into the default branch, and by nothing once anything here may deploy.
import type { SqlStorage } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import * as Acts from "../src/acts/acts.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as DeploymentsSql from "../src/deployments/deployments-sql.ts";
import * as GithubImportSql from "../src/github-import/github-import-sql.ts";
import * as MirrorSql from "../src/mirror/mirror-sql.ts";
import * as OverlapsSql from "../src/overlaps/overlaps-sql.ts";
import { siteOf } from "../src/pulls/pulls-site.ts";
import { T0, withCollab } from "./fixtures/collab-world.ts";

const HEAD = "b".repeat(40);
const REPO = 1001;

const measured = (sql: SqlStorage, paths: string[], headOid = HEAD): void => {
  OverlapsSql.putMeasure(sql, {
    ref: "refs/heads/cake",
    baseRef: "main",
    headOid,
    paths,
    wide: null,
    pull: null,
    pushedAt: T0,
    agentId: null,
    ownerId: null,
  });
};
const pull = (over: { repoId?: number; base?: string } = {}) => ({
  head: { ref: "cake", oid: HEAD, repoId: over.repoId ?? REPO },
  base: { ref: over.base ?? "main", oid: "a".repeat(40), repoId: REPO },
});

const ran = (sql: SqlStorage, event: string): void => {
  const { workflowId } = CiRunsSql.registerWorkflow(
    sql,
    REPO,
    { path: ".github/workflows/x.yml", name: "X" },
    T0,
  );
  CiRunsSql.insertRun(
    sql,
    REPO,
    {
      workflowId,
      title: null,
      event,
      headOid: HEAD,
      headBranch: "main",
      actor: { accountId: 1, ownerId: null },
      triggeringActor: { accountId: 1, ownerId: null },
      status: "queued",
      pulls: [],
      act: Acts.NOBODY,
      noSecrets: null,
    },
    T0,
  );
};

/** Whether it changes a website that nothing here puts online. */
const siteNotOnline = (...of: Parameters<typeof siteOf>): string => {
  const { changes, offline } = siteOf(...of);
  return offline ? changes : "no";
};

describe("a pull request that changes a website", () => {
  it("says so where nothing here puts it online, by the paths its own push measured", async () => {
    await withCollab(({ context }) => {
      const { sql } = context;
      expect(siteNotOnline(context, pull()), "not measured").toBe("no");
      measured(sql, ["cakes/plum.html", "README.md"]);
      expect(siteNotOnline(context, pull())).toBe("yes");
      expect(siteNotOnline(context, pull({ base: "next" }))).toBe("no");
      expect(siteNotOnline(context, pull({ repoId: 7 })), "a fork's").toBe(
        "no",
      );
      measured(sql, ["cakes/plum.html"], "c".repeat(40));
      expect(siteNotOnline(context, pull()), "of an older push").toBe("no");
      measured(sql, ["README.md", "src/main.rs"]);
      expect(siteNotOnline(context, pull()), "no page").toBe("no");
      measured(sql, ["index.html", ".github/workflows/site.yml"]);
      expect(siteNotOnline(context, pull()), "brings a workflow").toBe("no");
    });
  });

  it("leaves it to whether there's a page, for what a page may use and much else does", async () => {
    await withCollab(({ context }) => {
      const { sql } = context;
      const says = (...paths: string[]) => {
        measured(sql, paths);
        return siteNotOnline(context, pull());
      };
      for (const path of [
        "evenings.js",
        "src/App.tsx",
        "prices.json",
        "a.jpg",
        "recipes/plum-cake.md",
      ])
        expect(says("README.md", path), path).toBe("if-a-page");
      expect(says("evenings.js", "style.css"), "and a page's own").toBe("yes");
      expect(says("_includes/recipe.njk"), "a template").toBe("yes");
      for (const path of [
        "package.json",
        "web/package-lock.json",
        "tsconfig.json",
        "vite.config.ts",
        "evenings.test.js",
        "docs/README.md",
        "CHANGELOG.md",
      ])
        expect(says(path), path).toBe("no");
      expect(says("evenings.js", ".github/workflows/site.yml")).toBe("no");
      ran(sql, "push");
      expect(says("evenings.js"), "something may put it online").toBe("no");
    });
  });

  it("says nothing once something here may put it online", async () => {
    const quietBy: Record<string, (sql: SqlStorage) => void> = {
      "a deployment": (sql) => {
        DeploymentsSql.insertDeployment(sql, {
          repoId: REPO,
          sha: HEAD,
          ref: "main",
          task: "deploy",
          payload: {},
          environment: "production",
          description: "",
          creatorId: 1,
          creatorOwnerId: null,
          transient: false,
          production: true,
          createdAt: T0,
        });
      },
      "a mirror": (sql) => {
        MirrorSql.put(
          sql,
          { host: "github.com", path: "mona/cakes" },
          "MIRROR_KEY",
          1,
          T0,
        );
      },
      "a host its copy found": (sql) => {
        GithubImportSql.putRun(
          sql,
          {
            run: "r",
            repository: "mona/cakes",
            act: Acts.NOBODY,
            ownerId: 1,
            token: null,
          },
          "milestones",
          T0,
        );
        GithubImportSql.setSite(sql, { host: "vercel", at: T0 });
      },
      "a run on a push": (sql) => {
        ran(sql, "push");
      },
    };
    for (const [what, make] of Object.entries(quietBy))
      await withCollab(({ context }) => {
        measured(context.sql, ["index.html"]);
        expect(siteNotOnline(context, pull()), "before " + what).toBe("yes");
        make(context.sql);
        expect(siteNotOnline(context, pull()), what).toBe("no");
        expect(siteOf(context, pull()), what).toEqual({
          changes: "yes",
          offline: false,
        });
      });
    await withCollab(({ context }) => {
      measured(context.sql, ["index.html"]);
      ran(context.sql, "pull_request");
      expect(siteNotOnline(context, pull()), "tests alone").toBe("yes");
    });
  });
});
