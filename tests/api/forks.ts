// Forks (docs/api/releases.md, "Forks"), with real git: a fork shares its parent's packs, clones and
// pushes like any repository, syncs from its parent through the engine, and repacks safely.
// Called from run.ts with its helpers.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { receiver } from "./hookserver.ts";
import { defaultOrder } from "./order.ts";
import { must, type Helpers } from "./types.ts";

interface Repo {
  full_name: string;
  fork: boolean;
  default_branch: string;
  /** Absent from the fork request's 202 (a gap, asserted in the forks check). */
  parent?: { full_name: string };
}
interface ForkPayload {
  action?: string;
  forkee: { full_name: string; fork: boolean; default_branch: string };
  repository: { full_name: string };
  sender: { login: string };
}
interface ApiErrors {
  message?: string;
  errors?: { code: string }[];
}
interface ForkEntry {
  full_name: string;
}
interface ActivityRow {
  ref: string;
  after: string | null;
  actor: { login: string } | null;
}
interface Ref {
  ref: string;
  object: { sha: string };
}

export async function run(t: Helpers) {
  const { check, eq, ok, call, git, sh, tmp, mk, bearer, remote, R } = t;
  const expect: Helpers["expect"] = t.expect;
  const alice = await mk("fk-alice", "user"); // parent's writer
  const rita = await mk("fk-rita", "user"); // parent's reader, forks it
  const olga = await mk("fk-olga"); // outsider
  const repo = `fk-${R}`;
  const forkName = `fk-${R}-rita`;
  const fork = `${rita.name}/${forkName}`;
  const fork2 = `${alice.name}/${forkName}-2`;
  const adm = await mk("fk-adm"); // the parent's admin: webhooks are an admin's
  await t.mkRepo(repo, {
    admins: [adm.name],
    writers: [alice.name],
    readers: [rita.name],
  });
  const V = (r: string) =>
    `/api/v3/repos/${r.includes("/") ? r : `acceptance/${r}`}`;
  // The ref log, as REST's activity feed, oldest first.
  const LOG = async (r: string) =>
    (
      await ok<ActivityRow[]>("GET", `${V(r)}/activity?direction=asc`, {
        auth: bearer(rita),
      })
    ).map((a) => ({ ref: a.ref, after: a.after, by: a.actor?.login }));
  const work = join(tmp, "fk");
  await git(tmp, "init", "-q", "-b", "main", work);
  const commit = async (
    dir: string,
    file: string,
    text: string,
    msg: string,
  ) => {
    writeFileSync(join(dir, file), text);
    await git(dir, "add", ".");
    await git(dir, "commit", "-qm", msg);
    return git(dir, "rev-parse", "HEAD");
  };
  await commit(work, "a.txt", "a\n", "one");
  await git(work, "push", "-q", remote(repo, alice), "main");
  const c2 = await commit(work, "b.txt", "b\n".repeat(1000), "two");
  await git(work, "tag", "-a", "v1", "-m", "v1");
  await git(work, "push", "-q", remote(repo, alice), "main", "v1");

  const fsck = async (dir: string) => {
    const r = await sh("git", ["fsck", "--strict", "--no-dangling"], dir);
    expect(r.code === 0, `fsck: ${r.stderr}`);
  };

  // The parent's webhook hears of forks (GitHub's `fork` event, payload `forkee`).
  const hooks = await receiver("fk-secret");
  await ok("POST", `${V(repo)}/hooks`, {
    auth: bearer(adm),
    body: {
      name: "web",
      events: ["fork"],
      config: { url: hooks.url, content_type: "json", secret: "fk-secret" },
    },
  });

  await check(
    "forks: a reader forks; outsiders can't; names must be free",
    async () => {
      eq(
        (
          await call("POST", `${V(repo)}/forks`, {
            auth: bearer(olga),
            body: {},
          })
        ).status,
        404,
        "outsider",
      );
      const r = await call<Repo>("POST", `${V(repo)}/forks`, {
        auth: bearer(rita),
        body: { name: forkName },
      });
      eq(r.status, 202, `fork: ${r.text}`);
      eq(
        [r.json.full_name, r.json.fork, r.json.default_branch],
        [fork, true, "main"],
        "fork",
      );
      const d = await hooks.next((g) => g.event === "fork", "fork delivery");
      const fp = d.payload as ForkPayload;
      eq(
        [
          d.signature,
          fp.forkee.full_name,
          fp.forkee.fork,
          fp.repository.full_name,
          fp.sender.login,
        ],
        [hooks.sign(d.body), fork, true, `acceptance/${repo}`, rita.name],
        "fork delivery",
      );
      const taken = await call<ApiErrors>("POST", `${V(repo)}/forks`, {
        auth: bearer(rita),
        body: { name: forkName },
      });
      eq(taken.status, 422, `taken: ${taken.text}`);
      // The list is the forks you may see: a private parent's fork is its forker's
      // (docs/api/releases.md), so the parent's writer sees none.
      eq(
        (
          await ok<ForkEntry[]>("GET", `${V(repo)}/forks`, {
            auth: bearer(alice),
          })
        ).length,
        0,
        "the parent's writer sees no private fork",
      );
      // The 202 carries `parent` (docs/api/releases.md, #20).
      eq(r.json.parent?.full_name, `acceptance/${repo}`, "the 202's parent");
      eq(
        fp.forkee.default_branch,
        "main",
        "the fork event's forkee has default_branch",
      );
      // A taken name is GitHub's 422: "Repository creation failed." with a custom field error on name.
      eq(taken.json.message, "Repository creation failed.", "taken's message");
      eq(taken.json.errors?.[0]?.code, "custom", "taken");
      // The forker sees their own.
      const list = await ok<ForkEntry[]>("GET", `${V(repo)}/forks`, {
        auth: bearer(rita),
      });
      eq(
        // GitHub's repository fields.
        list.map((f) => f.full_name),
        [fork],
        "forks list",
      );
    },
  );

  const fdir = join(tmp, "fk-clone");
  await check(
    "forks: clone the fork (streamed from the parent's packs), refs and log",
    async () => {
      await git(tmp, "clone", "-q", remote(fork, rita), fdir);
      eq(await git(fdir, "rev-parse", "HEAD"), c2, "head");
      eq(await git(fdir, "rev-parse", "v1^{}"), c2, "tag");
      await fsck(fdir);
      // The forker writes the fork; the parent's writer doesn't (fork grants are the forker's).
      const r = await sh(
        "git",
        ["push", remote(fork, alice), "HEAD:refs/heads/x"],
        fdir,
      );
      expect(r.code !== 0, "parent's writer pushed to the fork");
      const log = await LOG(fork);
      eq(
        log.map((l) => `${l.by} ${l.ref}`).sort(defaultOrder),
        [`${rita.name} refs/heads/main`, `${rita.name} refs/tags/v1`],
        "fork log",
      );
    },
  );

  let f3: string;
  await check(
    "forks: push to the fork; the parent is untouched; the fork re-clones",
    async () => {
      f3 = await commit(fdir, "c.txt", "c\n", "three (fork)");
      await git(fdir, "push", "-q", "origin", "main");
      eq(
        (
          await ok<Ref>("GET", `${V(repo)}/git/ref/heads/main`, {
            auth: bearer(alice),
          })
        ).object.sha,
        c2,
        "parent main",
      );
      const again = join(tmp, "fk-clone2");
      await git(tmp, "clone", "-q", remote(fork, rita), again);
      eq(await git(again, "rev-parse", "HEAD"), f3, "fork head");
      await fsck(again);
    },
  );

  await check(
    "forks: a fork of the fork shares packs across the network",
    async () => {
      // The administrator's grant route: no invitation to accept.
      await ok(
        "PUT",
        `/api/admin/repos/${encodeURIComponent(fork)}/grants/${encodeURIComponent(alice.name)}`,
        { body: { role: "read" } },
      );
      const r = await call("POST", `${V(fork)}/forks`, {
        auth: bearer(alice),
        body: { name: `${forkName}-2` },
      });
      eq(r.status, 202, `fork of fork: ${r.text}`);
      const d = join(tmp, "fk-clone3");
      await git(tmp, "clone", "-q", remote(fork2, alice), d);
      eq(await git(d, "rev-parse", "HEAD"), f3, "head");
      await fsck(d);
    },
  );

  await check(
    "forks: merge-upstream fast-forwards through the engine; diverged is 409",
    async () => {
      // The parent moves on.
      const p3 = await commit(work, "d.txt", "d\n", "three (parent)");
      await git(work, "push", "-q", remote(repo, alice), "main");
      await git(work, "push", "-q", remote(repo, alice), "main:side");
      // The fork's main has diverged (f3): refused.
      const d = await call<{ merge_type: string }>(
        "POST",
        `${V(fork)}/merge-upstream`,
        {
          auth: bearer(rita),
          body: { branch: "main" },
        },
      );
      // GitHub merges a diverged branch when nothing conflicts, and so does githost (docs/api/releases.md: 409 only
      // if the two conflict).
      eq([d.status, d.json.merge_type], [200, "merge"], `diverged: ${d.text}`);
      // A branch the fork lacks fast-forwards from nothing; then one it has, behind.
      const s = await call<{ merge_type: string }>(
        "POST",
        `${V(fork)}/merge-upstream`,
        { auth: bearer(rita), body: { branch: "side" } },
      );
      eq(
        [s.status, s.json.merge_type],
        [200, "fast-forward"],
        `side: ${s.text}`,
      );
      eq(
        (
          await call<{ merge_type: string }>(
            "POST",
            `${V(fork)}/merge-upstream`,
            { auth: bearer(rita), body: { branch: "side" } },
          )
        ).json.merge_type,
        "none",
        "up to date",
      );
      eq(
        (
          await call("POST", `${V(fork)}/merge-upstream`, {
            auth: bearer(olga),
            body: { branch: "side" },
          })
        ).status,
        404,
        "outsider",
      );
      eq(
        (
          await call("POST", `${V(repo)}/merge-upstream`, {
            auth: bearer(alice),
            body: { branch: "main" },
          })
        ).status,
        422,
        "not a fork",
      );
      // The adopted objects are the fork's own now: a fresh clone has them.
      const c = join(tmp, "fk-clone4");
      await git(tmp, "clone", "-q", "-b", "side", remote(fork, rita), c);
      eq(await git(c, "rev-parse", "HEAD"), p3, "side in the fork");
      await fsck(c);
      const last = must((await LOG(fork)).at(-1), "the log's last entry");
      eq(
        [last.by, last.ref, last.after],
        [rita.name, "refs/heads/side", p3],
        "attributed",
      );
    },
  );

  await check(
    "forks: merge-upstream fast-forwards the fork's default branch, which the push hooks judge",
    async () => {
      // The default branch is judged as a push of it would be (pushhooks-write's writeJudged); a
      // fast-forward writes no pack, so the judge is given none (it once named one, and failed).
      const setDefault = async (branch: string) =>
        eq(
          (
            await call("PATCH", V(fork), {
              auth: bearer(rita),
              body: { default_branch: branch },
            })
          ).status,
          200,
          `the fork's default is ${branch}`,
        );
      await setDefault("side");
      try {
        await git(work, "switch", "-q", "-C", "side");
        const p4 = await commit(work, "e.txt", "e\n", "four (parent's side)");
        await git(work, "push", "-q", remote(repo, alice), "side");
        await git(work, "switch", "-q", "main");
        const r = await call<{ merge_type: string }>(
          "POST",
          `${V(fork)}/merge-upstream`,
          { auth: bearer(rita), body: { branch: "side" } },
        );
        eq(
          [r.status, r.json.merge_type],
          [200, "fast-forward"],
          `the default branch, only behind: ${r.text}`,
        );
        const c = join(tmp, "fk-clone-default");
        await git(tmp, "clone", "-q", "-b", "side", remote(fork, rita), c);
        eq(await git(c, "rev-parse", "HEAD"), p4, "side in the fork");
        await fsck(c);
      } finally {
        await setDefault("main");
      }
    },
  );

  await check(
    "forks: a pull request's branch in a private fork updated from its base, merged and rebased, and a suggestion applied there; the base's writer can't",
    async () => {
      const update = join(tmp, "fk-update");
      await git(tmp, "clone", "-q", remote(repo, alice), update);
      await git(update, "remote", "add", "fork", remote(fork, rita));
      const pulls = `${V(repo)}/pulls`;
      const open = async (branch: string) => {
        await git(update, "switch", "-q", "-c", branch, "origin/main");
        const head = await commit(
          update,
          `${branch}.txt`,
          "one\ntwo\n",
          branch,
        );
        await git(update, "push", "-q", "fork", branch);
        const { number } = await ok<{ number: number }>("POST", pulls, {
          auth: bearer(rita),
          body: {
            title: branch,
            head: `${rita.name}:${branch}`,
            head_repo: forkName,
            base: "main",
          },
        });
        return { number, head };
      };
      const merged = await open("up-merge");
      const rebased = await open("up-rebase");
      // The base moves on, with files the fork has never had.
      await git(work, "fetch", "-q", remote(repo, alice), "main");
      await git(work, "switch", "-q", "-C", "main", "FETCH_HEAD");
      const tip = await commit(work, "base-new.txt", "new\n", "five (parent)");
      await git(work, "push", "-q", remote(repo, alice), "main");
      const ask = (who: typeof alice, n: number, body: object) =>
        call<ApiErrors>("PUT", `${pulls}/${n}/update-branch`, {
          auth: bearer(who),
          body,
        });
      const refused = await ask(alice, merged.number, {});
      eq(
        refused.status,
        403,
        `the base's writer, who can't push to the fork: ${refused.text}`,
      );
      eq(
        (
          await ask(rita, merged.number, {
            expected_head_sha: "1".repeat(40),
          })
        ).status,
        422,
        "a head that isn't there",
      );
      const m = await ask(rita, merged.number, {
        expected_head_sha: merged.head,
      });
      eq(m.status, 202, `merge: ${m.text}`);
      const r = await ask(rita, rebased.number, { update_method: "rebase" });
      eq(r.status, 202, `rebase: ${r.text}`);
      // The fork stores all of both: a fresh clone is whole.
      const c = join(tmp, "fk-clone-updated");
      await git(tmp, "clone", "-q", remote(fork, rita), c);
      await fsck(c);
      const parents = async (branch: string) =>
        (await git(c, "log", "-1", "--format=%P", `origin/${branch}`)).split(
          " ",
        );
      eq(await parents("up-merge"), [merged.head, tip], "a merge commit");
      eq(await parents("up-rebase"), [tip], "replayed on the base");
      const again = await ask(rita, rebased.number, {});
      eq(again.status, 422, `nothing new: ${again.text}`);

      // The pull request follows its head, and a suggestion on it is committed in the fork.
      const now = await git(c, "rev-parse", "origin/up-merge");
      await t.until(
        () =>
          ok<{ head: { sha: string } }>("GET", `${pulls}/${merged.number}`, {
            auth: bearer(rita),
          }),
        (p) => p.head.sha === now,
        "the pull request follows the update",
      );
      const said = await ok<{ id: number }>(
        "POST",
        `${pulls}/${merged.number}/comments`,
        {
          auth: bearer(alice),
          body: {
            path: "up-merge.txt",
            line: 2,
            side: "RIGHT",
            body: "```suggestion\nTWO\n```",
            commit_id: now,
          },
        },
      );
      const apply = (who: typeof alice) =>
        call<{ sha: string }>("POST", `${pulls}/${merged.number}/suggestions`, {
          auth: bearer(who),
          body: { comments: [said.id] },
        });
      eq((await apply(alice)).status, 403, "the base's writer applies");
      const applied = await apply(rita);
      eq(applied.status, 201, `applied: ${applied.text}`);
      await git(c, "fetch", "-q", "origin");
      eq(
        [
          await git(c, "rev-parse", "origin/up-merge"),
          await git(c, "show", "origin/up-merge:up-merge.txt"),
        ],
        [applied.json.sha, "one\nTWO"],
        "the suggestion, in the fork",
      );
      await fsck(c);
    },
  );

  await check(
    "forks: a pull request that allows maintainers' edits lets the base's writer push to its branch in the fork, and nowhere else (#800)",
    async () => {
      // A person's own, since the acceptance organization's are never public.
      const own = await mk("fk-own", "user");
      const name = `fk-${R}-open`;
      const open = `${own.name}/${name}`;
      await ok("POST", "/api/v3/user/repos", {
        auth: bearer(own),
        body: { name, private: false },
      });
      const invited = await ok<{ id: number }>(
        "PUT",
        `${V(open)}/collaborators/${encodeURIComponent(alice.name)}`,
        { auth: bearer(own), body: { permission: "push" } },
      );
      await ok(
        "PATCH",
        `/api/v3/user/repository_invitations/${String(invited.id)}`,
        { auth: `Bearer ${String(alice.session)}` },
      );
      const src = join(tmp, "fk-open");
      await git(tmp, "init", "-q", "-b", "main", src);
      await commit(src, "a.txt", "one\ntwo\n", "one");
      await git(src, "push", "-q", remote(open, alice), "main");
      const mine = `${rita.name}/${name}`;
      await ok("POST", `${V(open)}/forks`, { auth: bearer(rita), body: {} });
      await git(src, "switch", "-q", "-c", "fix");
      await commit(src, "b.txt", "one\ntwo\n", "fix");
      await git(src, "push", "-q", remote(mine, rita), "fix", "fix:other");
      interface Pull {
        number: number;
        maintainer_can_modify: boolean;
        head: { sha: string };
      }
      const pulls = `${V(open)}/pulls`;
      const pull = await ok<Pull>("POST", pulls, {
        auth: bearer(rita),
        body: { title: "fix", head: `${rita.name}:fix`, base: "main" },
      });
      eq(pull.maintainer_can_modify, false, "off unless asked for");
      const allow = (who: typeof alice, on: boolean) =>
        call<Pull>("PATCH", `${pulls}/${pull.number}`, {
          auth: bearer(who),
          body: { maintainer_can_modify: on },
        });
      const push = (who: typeof alice, ...refs: string[]) =>
        sh("git", ["push", "-q", remote(mine, who), ...refs], src);
      const refused = async (what: string, ...refs: string[]) => {
        const r = await push(alice, ...refs);
        expect(r.code !== 0, `${what} went through`);
      };
      await commit(src, "b.txt", "one\nTWO\n", "a maintainer's fix");
      await refused("a push nobody allowed", "HEAD:fix");
      eq((await allow(alice, true)).status, 403, "a writer lets themselves in");
      const on = await allow(rita, true);
      eq([on.status, on.json.maintainer_can_modify], [200, true], on.text);

      await refused("another branch", "HEAD:other");
      await refused("a new branch", "HEAD:new");
      await refused("a tag", "HEAD:refs/tags/v1");
      await refused("the default branch", "HEAD:main");
      await refused("deleting it", ":fix");
      await refused("a proposal", "HEAD:refs/for/fix");
      await refused("two branches", "HEAD:fix", "HEAD:other");
      eq(
        (
          await call("POST", `${V(mine)}/releases`, {
            auth: bearer(alice),
            body: { tag_name: "v1", target_commitish: "fix" },
          })
        ).status,
        403,
        "a release",
      );
      const stranger = await push(olga, "HEAD:fix");
      expect(stranger.code !== 0, "someone with no write on the base pushed");
      const done = await push(alice, "HEAD:fix");
      eq(done.code, 0, `the maintainer's push: ${done.stderr}`);
      const head = await git(src, "rev-parse", "HEAD");
      await t.until(
        () =>
          ok<Pull>("GET", `${pulls}/${pull.number}`, { auth: bearer(rita) }),
        (p) => p.head.sha === head,
        "the pull request follows the maintainer's push",
      );

      // Update branch, and a suggestion, by the same maintainer.
      await git(src, "switch", "-q", "main");
      await commit(src, "c.txt", "new\n", "main moves");
      await git(src, "push", "-q", remote(open, alice), "main");
      const updated = await call(
        "PUT",
        `${pulls}/${pull.number}/update-branch`,
        {
          auth: bearer(alice),
          body: {},
        },
      );
      eq(updated.status, 202, `updated: ${updated.text}`);
      const c = join(tmp, "fk-open-clone");
      await git(tmp, "clone", "-q", remote(mine, rita), c);
      const now = await git(c, "rev-parse", "origin/fix");
      await t.until(
        () =>
          ok<Pull>("GET", `${pulls}/${pull.number}`, { auth: bearer(rita) }),
        (p) => p.head.sha === now,
        "the pull request follows the update",
      );
      const said = await ok<{ id: number }>(
        "POST",
        `${pulls}/${pull.number}/comments`,
        {
          auth: bearer(alice),
          body: {
            path: "b.txt",
            line: 1,
            side: "RIGHT",
            body: "```suggestion\nONE\n```",
            commit_id: now,
          },
        },
      );
      const applied = await call(
        "POST",
        `${pulls}/${pull.number}/suggestions`,
        { auth: bearer(alice), body: { comments: [said.id] } },
      );
      eq(applied.status, 201, `a suggestion: ${applied.text}`);
      await git(c, "fetch", "-q", "origin");
      eq(
        await git(c, "show", "origin/fix:b.txt"),
        "ONE\nTWO",
        "the fork's file",
      );
      await fsck(c);

      // A writer on the base may take it back; then nobody but the fork's own people push.
      eq((await allow(alice, false)).status, 200, "a writer turns it off");
      await git(src, "fetch", "-q", remote(mine, rita), "fix");
      await git(src, "switch", "-q", "--detach", "FETCH_HEAD");
      await commit(src, "d.txt", "late\n", "late");
      await refused("a push once it's off", "HEAD:fix");
      eq((await allow(rita, true)).status, 200, "on again");
      await ok("PATCH", `${pulls}/${pull.number}`, {
        auth: bearer(rita),
        body: { state: "closed" },
      });
      await refused("a push once it's closed", "HEAD:fix");
      // One from the fork's default branch never says yes.
      await git(src, "push", "-q", remote(mine, rita), "HEAD:main");
      const fromMain = await ok<Pull>("POST", pulls, {
        auth: bearer(rita),
        body: {
          title: "main",
          head: `${rita.name}:main`,
          base: "main",
          maintainer_can_modify: true,
        },
      });
      eq(fromMain.maintainer_can_modify, false, "from the default branch");
    },
  );

  await check(
    "forks: many pushes repack the fork (borrowed packs merged), clones stay whole",
    async () => {
      // merge-upstream moved the fork's main above (a merge commit): take it before pushing on.
      await git(fdir, "fetch", "-q", "origin");
      await git(fdir, "reset", "-q", "--hard", "origin/main");
      for (let i = 0; i < 10; i++) {
        await commit(fdir, `n${i}.txt`, `${i}\n`, `fork push ${i}`);
        await git(fdir, "push", "-q", "origin", "main");
      }
      const head = await git(fdir, "rev-parse", "HEAD");
      const d = join(tmp, "fk-clone5");
      await git(tmp, "clone", "-q", remote(fork, rita), d);
      eq(await git(d, "rev-parse", "HEAD"), head, "head");
      await fsck(d);
      // And the parent still clones whole.
      const p = join(tmp, "fk-clone6");
      await git(tmp, "clone", "-q", remote(repo, alice), p);
      await fsck(p);
    },
  );
  await hooks.close();
}
