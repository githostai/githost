// tests/gh: gh secret, variable, label, release, ruleset and repo fork / sync / delete, as the person
// who claimed the host, on repositories and an organization they own. Each write is read back over REST.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GhCtx } from "./types.ts";

export default async function more(t: GhCtx) {
  const { R, BASE, tmp, owner, ghUser, check, eq } = t;
  const expect: GhCtx["expect"] = t.expect; // an assertion function must be called through an annotated name
  const me = ghUser(owner);
  const rest = async <T = unknown>(path: string): Promise<T> =>
    JSON.parse((await me.gh(["api", path])).stdout) as T;
  /** Whether `path` answers 404. */
  const gone = async (path: string): Promise<boolean> => {
    const r = await me.gh(["api", path], { ok: false });
    return r.code !== 0 && r.stderr.includes("HTTP 404");
  };
  const org = `more-${R}`.toLowerCase();
  const name = `more-${R}`;
  const full = `${owner.login}/${name}`;
  const at = ["-R", full];
  const made = await fetch(BASE + "/api/v3/admin/organizations", {
    method: "POST",
    headers: {
      authorization: `Bearer ${owner.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ login: org }),
  });
  expect(
    made.ok,
    `POST /api/v3/admin/organizations: ${made.status} ${await made.text()}`,
  );
  await me.gh(["repo", "create", full, "--private"]);
  const dir = join(tmp, `more-${name}`);
  mkdirSync(dir);
  me.git(["init", "-q", "-b", "main"], dir);
  writeFileSync(join(dir, "README.md"), `# ${name}\n`);
  me.git(["add", "."], dir);
  me.git(["commit", "-qm", "first"], dir);
  me.git(["push", "-q", `https://githost.test/${full}.git`, "main"], dir);

  await check("gh secret set, list, delete: a repository's", async () => {
    await me.gh(["secret", "set", "S_REPO", ...at, "--body", "not-a-secret"]);
    const l = await me.gh(["secret", "list", ...at]);
    expect(l.stdout.includes("S_REPO"), `list:\n${l.stdout}`);
    await me.gh(["secret", "delete", "S_REPO", ...at]);
    expect(await gone(`repos/${full}/actions/secrets/S_REPO`), "still there");
  });
  await check("gh secret set, list, delete: an organization's", async () => {
    const all = ["--org", org];
    await me.gh([
      "secret",
      "set",
      "S_ORG",
      ...all,
      "--visibility",
      "all",
      "--body",
      "not-a-secret",
    ]);
    const l = await me.gh(["secret", "list", ...all]);
    expect(/S_ORG\s.*ALL/i.test(l.stdout), `list:\n${l.stdout}`);
    await me.gh(["secret", "delete", "S_ORG", ...all]);
    expect(await gone(`orgs/${org}/actions/secrets/S_ORG`), "still there");
  });
  await check(
    "gh variable set, get, list, delete: a repository's",
    async () => {
      await me.gh(["variable", "set", "V_REPO", ...at, "--body", "one"]);
      await me.gh(["variable", "set", "V_REPO", ...at, "--body", "two"]);
      eq(
        (await me.gh(["variable", "get", "V_REPO", ...at])).stdout.trim(),
        "two",
        "get",
      );
      const l = await me.gh(["variable", "list", ...at]);
      expect(/V_REPO\s+two/.test(l.stdout), `list:\n${l.stdout}`);
      await me.gh(["variable", "delete", "V_REPO", ...at]);
      expect(
        await gone(`repos/${full}/actions/variables/V_REPO`),
        "still there",
      );
    },
  );
  await check(
    "gh variable set, get, list, delete: an environment's",
    async () => {
      const path = `repos/${full}/environments/staging`;
      await me.gh(["api", "-X", "PUT", path]);
      const its = [...at, "--env", "staging"];
      await me.gh(["variable", "set", "V_ENV", ...its, "--body", "one"]);
      await me.gh(["variable", "set", "V_ENV", ...its, "--body", "two"]);
      eq(
        (await me.gh(["variable", "get", "V_ENV", ...its])).stdout.trim(),
        "two",
        "get",
      );
      const l = await me.gh(["variable", "list", ...its]);
      expect(/V_ENV\s+two/.test(l.stdout), `list:\n${l.stdout}`);
      expect(
        await gone(`repos/${full}/actions/variables/V_ENV`),
        "the repository has it too",
      );
      await me.gh(["variable", "delete", "V_ENV", ...its]);
      expect(await gone(`${path}/variables/V_ENV`), "still there");
    },
  );
  await check(
    "gh variable set, get, list, delete: an organization's",
    async () => {
      const all = ["--org", org];
      const set = (value: string) =>
        me.gh([
          "variable",
          "set",
          "V_ORG",
          ...all,
          "--visibility",
          "all",
          "--body",
          value,
        ]);
      await set("one");
      await set("two");
      eq(
        (await me.gh(["variable", "get", "V_ORG", ...all])).stdout.trim(),
        "two",
        "get",
      );
      const l = await me.gh(["variable", "list", ...all]);
      expect(/V_ORG\s+two\s.*ALL/i.test(l.stdout), `list:\n${l.stdout}`);
      await me.gh(["variable", "delete", "V_ORG", ...all]);
      expect(await gone(`orgs/${org}/actions/variables/V_ORG`), "still there");
    },
  );
  await check("gh label create, edit, delete", async () => {
    await me.gh([
      "label",
      "create",
      "walked",
      ...at,
      "--color",
      "ededed",
      "--description",
      "Made by gh",
    ]);
    await me.gh(["label", "edit", "walked", ...at, "--name", "walked-on"]);
    const j = await rest<{ color: string; description: string }>(
      `repos/${full}/labels/walked-on`,
    );
    eq([j.color, j.description], ["ededed", "Made by gh"], "label");
    await me.gh(["label", "delete", "walked-on", ...at, "--yes"]);
    expect(await gone(`repos/${full}/labels/walked-on`), "still there");
  });
  await check("gh release create, list, download, edit, delete", async () => {
    const file = join(tmp, `asset-${R}.bin`);
    writeFileSync(file, Buffer.from(Array.from({ length: 4096 }, (_, i) => i)));
    await me.gh([
      "release",
      "create",
      "v1",
      ...at,
      "--title",
      "One",
      "--notes",
      "First",
      file,
    ]);
    const l = await me.gh(["release", "list", ...at]);
    expect(/One\s+Latest\s+v1/.test(l.stdout), `list:\n${l.stdout}`);
    const into = join(tmp, `release-${R}`);
    mkdirSync(into);
    await me.gh(["release", "download", "v1", ...at, "--dir", into]);
    const sha = (p: string): string =>
      createHash("sha256").update(readFileSync(p)).digest("hex");
    eq(sha(join(into, `asset-${R}.bin`)), sha(file), "the asset's bytes");
    await me.gh(["release", "edit", "v1", ...at, "--title", "One, edited"]);
    eq(
      (await rest<{ name: string }>(`repos/${full}/releases/tags/v1`)).name,
      "One, edited",
      "title",
    );
    await me.gh(["release", "delete", "v1", ...at, "--yes"]);
    expect(await gone(`repos/${full}/releases/tags/v1`), "still there");
  });
  await check("gh release create --generate-notes", async () => {
    await me.gh(["release", "create", "v1", ...at, "--generate-notes"]);
    const made = await rest<{ name: string; body: string }>(
      `repos/${full}/releases/tags/v1`,
    );
    eq(made.name, "v1", "its name");
    expect(
      made.body.includes("**Full Changelog**: ") &&
        made.body.includes(`/${full}/commits/v1`),
      `notes:\n${made.body}`,
    );
    await me.gh(["release", "delete", "v1", ...at, "--yes"]);
  });
  await check("gh ruleset list, view, check", async () => {
    const r = await me.gh(
      ["api", `repos/${full}/rulesets`, "--method", "POST", "--input", "-"],
      {
        input: JSON.stringify({
          name: "keep main",
          target: "branch",
          enforcement: "active",
          conditions: {
            ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] },
          },
          rules: [{ type: "deletion" }],
        }),
      },
    );
    const { id } = JSON.parse(r.stdout) as { id: number };
    const l = await me.gh(["ruleset", "list", ...at]);
    const row = l.stdout.split("\n").find((x) => x.startsWith(String(id)));
    expect(
      row !== undefined && row.includes("main") && row.includes(full),
      `list, for ${id}:\n${l.stdout}`,
    );
    const v = await me.gh(["ruleset", "view", String(id), ...at]);
    expect(v.stdout.includes("Enforcement: Active"), `view:\n${v.stdout}`);
    const c = await me.gh(["ruleset", "check", "main", ...at]);
    expect(c.stdout.includes("deletion"), `check:\n${c.stdout}`);
  });
  await check("gh repo fork, sync, delete", async () => {
    const parent = `${org}/up-${R}`;
    const fork = `${owner.login}/up-${R}`;
    await me.gh(["repo", "create", parent, "--public"]);
    const up = join(tmp, `up-${R}`);
    mkdirSync(up);
    me.git(["init", "-q", "-b", "main"], up);
    const push = (text: string): string => {
      writeFileSync(join(up, "a.txt"), text);
      me.git(["add", "."], up);
      me.git(["commit", "-qm", text], up);
      me.git(["push", "-q", `https://githost.test/${parent}.git`, "main"], up);
      return me.git(["rev-parse", "HEAD"], up).trim();
    };
    push("one");
    await me.gh(["repo", "fork", parent, "--clone=false"]);
    const f = await rest<{ fork: boolean; parent: { full_name: string } }>(
      `repos/${fork}`,
    );
    eq([f.fork, f.parent.full_name], [true, parent], "the fork's parent");
    const want = push("two");
    const tip = async (): Promise<string> =>
      (
        await rest<{ object: { sha: string } }>(
          `repos/${fork}/git/ref/heads/main`,
        )
      ).object.sha;
    expect((await tip()) !== want, "the fork had the parent's commit already");
    await me.gh(["repo", "sync", fork]);
    eq(await tip(), want, "the fork's main after the sync");
    await me.gh(["repo", "delete", fork, "--yes"]);
    expect(await gone(`repos/${fork}`), "the fork is still there");
    eq(
      (await rest<{ full_name: string }>(`repos/${parent}`)).full_name,
      parent,
      "its parent",
    );
  });
}
