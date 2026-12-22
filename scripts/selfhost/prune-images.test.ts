import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { CfResult } from "./cf.ts";
import {
  digestOf,
  imagesInUse,
  isOurs,
  missing,
  KEEP_DAYS,
  prunable,
  tagged,
  untagged,
} from "./prune-images.ts";

const sha = (c: string) => `sha256:${c.repeat(64)}`;
const ref = (c: string) =>
  `registry.cloudflare.com/acc/githost-agent@${sha(c)}`;
const tag = (c: string) => `src-${c.repeat(24)}`;

const ok = (v: unknown, info?: unknown): CfResult => ({
  code: 0,
  stdout: JSON.stringify(v),
  stderr: info === undefined ? "" : `result_info: ${JSON.stringify(info)}\n`,
});

const version = (id: string, image?: string) => ({
  id,
  containers:
    image === undefined
      ? undefined
      : [{ class_name: "C", name: "gh-agent", images: { agent: ref(image) } }],
});

/** An account: two Workers, one serving a version that's no longer among its newest. */
function account(over: Record<string, CfResult> = {}) {
  const answers: Record<string, CfResult> = {
    "workers list --per-page 100 --page 1": ok([{ name: "a" }], {
      total_count: 2,
    }),
    "workers list --per-page 100 --page 2": ok([{ name: "b" }], {
      total_count: 2,
    }),
    "workers deployments list --worker a": ok({
      deployments: [{ versions: [{ version_id: "a2" }] }],
    }),
    "workers versions list --worker a --per-page 10": ok([
      version("a2", "1"),
      version("a1", "2"),
    ]),
    "workers deployments list --worker b": ok({
      deployments: [
        { versions: [{ version_id: "old" }] },
        { versions: [{ version_id: "older" }] },
      ],
    }),
    "workers versions list --worker b --per-page 10": ok([version("b9")]),
    "workers versions get old --worker b": ok(version("old", "3")),
    "containers applications list": ok([{ id: "app" }]),
    "containers applications instances list --application-id app --state active --per-page 100":
      ok([{ image: ref("4") }], { next_page_token: "t" }),
    "containers applications instances list --application-id app --state active --per-page 100 --page-token t":
      ok([{ image: ref("5") }], {}),
    "containers snapshots list --per-page 100": ok(
      [{ image_digest: sha("6") }],
      { next_page_token: "s" },
    ),
    "containers snapshots list --per-page 100 --page-token s": ok(
      [{ image_digest: sha("7") }],
      {},
    ),
    ...over,
  };
  return (args: string[]): Promise<CfResult> => {
    const r = answers[args.join(" ")];
    if (r === undefined) throw new Error(`unexpected: cf ${args.join(" ")}`);
    return Promise.resolve(r);
  };
}

const atOnce = () => Promise.resolve();

void describe("imagesInUse", () => {
  void it("reads every Worker, running container and saved disk, every page", async () => {
    const used = await imagesInUse(account(), atOnce);
    assert.deepEqual([...used.refs].sort(), ["1", "2", "3", "4", "5"].map(ref));
    assert.deepEqual([...used.disks].sort(), ["6", "7"].map(sha));
  });

  const failed: CfResult = { code: 1, stdout: "", stderr: "[10000] no" };
  for (const [what, over] of Object.entries({
    "a Worker's versions": {
      "workers versions list --worker b --per-page 10": failed,
    },
    "the second page of saved disks": {
      "containers snapshots list --per-page 100 --page-token s": failed,
    },
    "the running containers": {
      "containers applications instances list --application-id app --state active --per-page 100":
        failed,
    },
    "whether there are more saved disks": {
      "containers snapshots list --per-page 100": ok([]),
    },
    "every Worker": {
      "workers list --per-page 100 --page 2": ok([], { total_count: 2 }),
    },
    "a running container's digest": {
      "containers applications instances list --application-id app --state active --per-page 100":
        ok([{ image: "registry.cloudflare.com/acc/githost-agent:latest" }], {}),
    },
    "a saved disk's image": {
      "containers snapshots list --per-page 100": ok([{}], {}),
    },
  }))
    void it(`stops when it can't read ${what}`, async () => {
      await assert.rejects(imagesInUse(account(over), atOnce));
    });

  void it("counts a disk saved as its container stopped, listed only a while later", async () => {
    const none = ok([], {});
    const over: Record<string, CfResult> = {
      "containers applications instances list --application-id app --state active --per-page 100":
        none,
      "containers snapshots list --per-page 100": none,
    };
    const run = account(over);
    let listed = false;
    const used = await imagesInUse(
      (args) =>
        listed && args[1] === "snapshots"
          ? Promise.resolve(ok([{ image_digest: sha("8") }], {}))
          : run(args),
      () => {
        listed = true;
        return Promise.resolve();
      },
    );
    assert.equal(used.disks.has(sha("8")), true);
  });

  void it("stops when no Worker names an image", async () => {
    await assert.rejects(
      imagesInUse(
        account({
          "workers versions list --worker a --per-page 10": ok([version("a2")]),
          "workers versions get old --worker b": ok(version("old")),
        }),
        atOnce,
      ),
      /no Worker in the account names an image/,
    );
  });
});

void describe("prunable", () => {
  const now = Date.parse("2026-12-20T00:00:00Z");
  const old = now - (KEEP_DAYS + 1) * 24 * 60 * 60 * 1000;
  const images: Record<string, { digest: string; made: number | undefined }> = {
    [tag("a")]: { digest: sha("a"), made: old },
    [tag("b")]: { digest: sha("b"), made: old },
    [tag("c")]: { digest: sha("c"), made: now - 1000 },
    [tag("d")]: { digest: sha("d"), made: undefined },
    // Another tag of the image in use.
    [tag("e")]: { digest: sha("b"), made: old },
  };
  const reg = {
    manifest: (_: string, t: string) =>
      Promise.resolve(
        images[t] === undefined ? null : { digest: images[t].digest },
      ),
    created: (_: string, t: string) => Promise.resolve(images[t]?.made),
  };
  const all = Object.keys(images).map((t) => ({
    repo: "githost-agent",
    tag: t,
  }));

  const inUse = (refs: string[], disks: string[] = []) => ({
    refs: new Set(refs.map(ref)),
    disks: new Set(disks.map(sha)),
  });
  const old1 = [{ repo: "githost-agent", tag: tag("a"), digest: sha("a") }];

  void it("takes only what's old and unused", async () => {
    const ours = await tagged(reg, "acc", all);
    for (const used of [inUse(["b"]), inUse([], ["b"])])
      assert.deepEqual(await prunable(reg, "acc", ours, used, now), old1);
  });

  void it("leaves tags that aren't githost's", async () => {
    const others = [
      { repo: "cs-trial", tag: tag("a") },
      { repo: "githost-agent", tag: "latest" },
    ];
    assert.deepEqual(await tagged(reg, "acc", others), []);
  });

  void it("stops when an image can't be read", async () => {
    const no = () => Promise.reject(new Error("503"));
    await assert.rejects(tagged({ manifest: no }, "acc", all));
    const ours = await tagged(reg, "acc", all);
    await assert.rejects(
      prunable({ created: no }, "acc", ours, inUse([]), now),
    );
  });

  void it("names what's in use that no tag names, and not another program's", async () => {
    const used = inUse(["b", "f"], ["a", "9"]);
    used.refs.add(`registry.cloudflare.com/acc/githost-probe@${sha("8")}`);
    assert.deepEqual(untagged(used, await tagged(reg, "acc", all)), {
      refs: [`githost-agent@${sha("f")}`],
      disks: [sha("9")],
    });
  });
});

void it("tells an image whose tag moved on from one that's gone", async () => {
  const moved = `githost-agent@${sha("e")}`;
  const gone = `githost-agent@${sha("f")}`;
  const reg = {
    manifest: (repo: string, r: string) =>
      Promise.resolve(
        repo === "acc/githost-agent" && r === sha("e") ? { digest: r } : null,
      ),
  };
  assert.deepEqual(await missing(reg, "acc", [moved, gone]), [gone]);
  assert.deepEqual(await missing(reg, "acc", [moved]), []);
});

void it("knows githost's tags, a stage on a base included", () => {
  assert.equal(isOurs("githost-dc-go", `${tag("a")}-${"b".repeat(12)}`), true);
  assert.equal(isOurs("githost-agent", `${tag("a")}-x`), false);
  assert.throws(() => digestOf("registry.cloudflare.com/acc/x:latest"));
});
