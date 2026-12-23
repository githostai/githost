// What somebody who's been blocked reads on an issue of a deployed githost, and that they can't write there
// (githost#388). Two test accounts, each in its own run, at the same time: the one named in WALK_OWNER makes a public
// repository with an issue and blocks the other, who reads it.
//
//   WALK_MEET=<a new folder> WALK_OWNER=<login> WALK_OTHER=<login> GITHOST_WALK_TOKEN="$(cat <file>)" \
//     node scripts/live.ts --stand-in <login> scripts/walk-blocked.ts
//
// They wait for each other through files in WALK_MEET. The other must have no role in anything of the owner's: githost
// refuses to block somebody who has one. The block is lifted and the repository deleted at the end.
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { env } from "./env.ts";
import type { LiveWalk } from "./live.ts";

const NAME = "walk-58-blocked";
const WHY = "Whoever owns this repository has blocked you";

const need = (name: string): string => {
  const v = env(name);
  if (v === undefined) throw new Error(`${name} isn't set`);
  return v;
};
const field = (body: unknown, key: string): string =>
  String(Reflect.get(Object(body), key));

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, step, check, api, shot } = w;
  const meet = need("WALK_MEET");
  const owner = need("WALK_OWNER");
  const other = need("WALK_OTHER");
  const repo = `${owner}/${NAME}`;
  const say = (what: string, value = ""): Promise<void> =>
    writeFile(join(meet, what), value);
  const hear = async (what: string): Promise<string> => {
    for (let left = 240; left > 0; left--) {
      if (existsSync(join(meet, what)))
        return await readFile(join(meet, what), "utf8");
      if (existsSync(join(meet, "over")))
        throw new Error("the other run ended early");
      await new Promise((r) => setTimeout(r, 1_000));
    }
    throw new Error("the other run never came to it");
  };

  if (field((await api("GET", "/user")).body, "login") === owner) {
    let made = false;
    let blocked = false;
    try {
      step("makes a repository with an issue");
      const r = await api("POST", "/user/repos", {
        name: NAME,
        private: false,
        auto_init: true,
      });
      made = r.status === 201;
      check("the repository is made", made, r.status);
      const issue = await api("POST", `/repos/${repo}/issues`, {
        title: "The lamp by the door flickers",
        body: "It started this morning.",
      });
      check("and its issue", issue.status === 201, issue.status);

      step("blocks the other");
      const put = await api("PUT", `/user/blocks/${other}`);
      blocked = put.status === 204;
      check("the other is blocked", blocked, {
        status: put.status,
        said: field(put.body, "message"),
      });
      if (blocked) {
        await say("blocked", field(issue.body, "number"));
        await hear("looked");
      }
    } finally {
      step("deletes what it made");
      await say("over");
      if (blocked) {
        const free = await api("DELETE", `/user/blocks/${other}`);
        check("the other is unblocked", free.status === 204, free.status);
      }
      if (made) {
        const gone = await api("DELETE", `/repos/${repo}`);
        check("the repository is deleted", gone.status === 204, gone.status);
      }
    }
    return;
  }

  step("reads an issue where they're blocked");
  const issue = await hear("blocked");
  try {
    await page.goto(`${base}/${repo}/issues/${issue}`);
    const all = (await page.locator("main").innerText()).replace(/\s+/g, " ");
    check("the reason is there once", all.split(WHY).length === 2, all);
    check(
      "and there's no comment box",
      (await page.locator("main textarea:visible").count()) === 0,
    );
    await shot("blocked-1440", true);
    await page.setViewportSize({ width: 390, height: 844 });
    await shot("blocked-390", true);
    const comment = await api(
      "POST",
      `/repos/${repo}/issues/${issue}/comments`,
      { body: "Can I still write here?" },
    );
    check("a comment over REST is refused", comment.status === 403, {
      status: comment.status,
      said: field(comment.body, "message"),
    });
  } finally {
    await say("looked");
  }
}
