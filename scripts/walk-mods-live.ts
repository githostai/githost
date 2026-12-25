// Two ready-made mods added from a phone, and each one doing what it says, on a deployed githost (githost#881). It makes
// a repository of its own, adds both on their pages, pushes what each refuses and what it lets in, and deletes it all.
//
//   GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts --stand-in <login> scripts/walk-mods-live.ts
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LiveWalk } from "./live.ts";

const NAME = `walk-mods-${Date.now().toString(36)}`;

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, step, check, shot, api } = w;
  page.setDefaultTimeout(30_000);
  const said = (body: unknown, field: string): string =>
    String((body as Record<string, unknown> | undefined)?.[field]);
  const me = said((await api("GET", "/user")).body, "login");
  const repo = `${me}/${NAME}`;
  const folder = mkdtempSync(join(tmpdir(), "walk-mods-"));
  let key: string | undefined;
  try {
    step("makes a repository");
    const made = await api("POST", "/user/repos", {
      name: NAME,
      private: true,
      auto_init: true,
    });
    check("it's made", made.status === 201, made.status);

    await page.setViewportSize({ width: 390, height: 844 });
    step("finds Mods from the Overview");
    await page.goto(`${base}/${repo}`);
    await page.getByRole("link", { name: "Add a mod" }).click();
    await page.waitForURL(`**/${repo}/mods`);
    await shot("cards");
    for (const mod of ["no-large-files", "no-home-paths"]) {
      step(`adds ${mod} on its page`);
      await page.goto(`${base}/${repo}/mods/${mod}`);
      await page.locator(".offer").first().waitFor();
      await shot(`${mod}-offer`);
      const wide = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`${mod}'s page fits a phone`, wide <= 0, wide);
      await page.getByText("Try it on a file you make up").click();
      await page.getByRole("button", { name: "Try it on this file" }).click();
      const says = page.locator(".made-says");
      await says.waitFor({ timeout: 60_000 });
      const said = await says.innerText();
      check(
        `${mod} would refuse the file it comes filled in with`,
        said.startsWith("It would refuse this"),
        said,
      );
      await shot(`${mod}-made-up`, true);
      await page.locator(".offer-add button:visible").first().click();
      await page.waitForURL(
        (u) => u.pathname.includes("/compare/") || u.searchParams.has("did"),
      );
      await shot(`${mod}-added`);
      await page.getByRole("link", { name: "See it below" }).click();
      await page.waitForTimeout(700);
      const top =
        (await page.locator(`[id="mod-${mod}.ts"]`).boundingBox())?.y ?? -1;
      check(
        `See it below brings ${mod} onto the screen`,
        top >= 0 && top < 700,
        top,
      );
      await shot(`${mod}-row`);
    }

    step("pushes what each refuses");
    const token = await api("POST", "/user/tokens", {
      name: NAME,
      permissions: { contents: "write", workflows: "write" },
      repositories: [repo],
    });
    key = said(token.body, "id");
    const secret = said(token.body, "token");
    check("a key to push with is made", token.status === 201, token.status);
    const git = (...args: string[]): { ok: boolean; out: string } => {
      const env = {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        WALK_KEY: secret,
      };
      const helper = `!f() { echo username=${me}; echo "password=$WALK_KEY"; }; f`;
      try {
        const out = execFileSync(
          "sh",
          [
            "-c",
            'exec git -c credential.helper= -c credential.helper="$0" -c user.name=walk -c user.email=walk@example.com "$@" 2>&1',
            helper,
            ...args,
          ],
          { cwd: folder, env, encoding: "utf8" },
        );
        return { ok: true, out };
      } catch (error) {
        return {
          ok: false,
          out: (error as { stdout?: string }).stdout ?? "",
        };
      }
    };
    const words = (out: string): string =>
      out.replaceAll(secret, "(key)").replace(/\s+/g, " ").slice(0, 900);
    const clone = git("clone", "-q", `${base}/${repo}.git`, ".");
    check("it's cloned", clone.ok, clone.ok ? undefined : words(clone.out));
    /** Commits `path` on what's there, pushes it, and puts the clone back where it was. */
    const push = (
      path: string,
      content: string | Buffer,
    ): { ok: boolean; out: string } => {
      writeFileSync(join(folder, path), content);
      git("add", "-A");
      git("commit", "-qm", `Add ${path}`);
      const pushed = git("push", "origin", "HEAD");
      if (!pushed.ok) git("reset", "-q", "--hard", "@{u}");
      return pushed;
    };
    const large = push("map.bin", Buffer.alloc(12_000_000, 7));
    console.log(`large says: ${words(large.out)}`);
    check(
      "a 12 MB file is refused, by name",
      !large.ok && large.out.includes("map.bin"),
    );
    const mine = ["", "Users", "ana", "tides", "run.sh"].join("/");
    const path = push("setup.md", `Run it with ${mine}\n`);
    console.log(`path says: ${words(path.out)}`);
    check(
      "a path into somebody's home folder is refused, with its line",
      !path.ok && path.out.includes("setup.md:1"),
    );
    const its = `${base}/${repo}/mods/no-home-paths`;
    check("git links the mod's own page", path.out.includes(its));
    step("opens the page git linked");
    await page.goto(its);
    const own = (await page.locator("main").innerText()).replace(/\s+/g, " ");
    check(
      "it starts with what the mod told them",
      own.includes("It refused your change") && own.includes("setup.md:1"),
      own.slice(0, 900),
    );
    await shot("own-page", true);
    step("pushes what goes in");
    const fine = push("setup.md", "Run it with ./run.sh\n");
    check(
      "the same file without the path goes in",
      fine.ok,
      fine.ok ? undefined : words(fine.out),
    );

    step("looks at what the Mods page says of it");
    await page.goto(`${base}/${repo}/mods`);
    await shot("mods-after", true);
    for (const [mod, file] of [
      ["no-large-files", "map.bin"],
      ["no-home-paths", "setup.md:1"],
    ] as const) {
      const row = await page.locator(`[id="mod-${mod}.ts"]`).innerText();
      check(
        `${mod}'s row keeps what it refused, after a push that went in`,
        /last let a push through/.test(row) &&
          row.includes("Refused a push") &&
          row.includes(`You were told: ${file}`),
        row,
      );
    }
    console.log(
      `mods says: ${(await page.locator("main").innerText()).replace(/\s+/g, " ").slice(0, 1500)}`,
    );

    // A photo's text, or a page too long to read whole, is left out of what a mod is shown: no trial gone wrong.
    step("pushes a photo and a long page, and tries the one that reads text");
    const photo = push("beans.jpg", randomBytes(200_000));
    check("a photo goes in", photo.ok, photo.ok ? undefined : words(photo.out));
    const long = push("seeds.html", "<p>beans</p>\n".repeat(60_000));
    check(
      "a long page goes in",
      long.ok,
      long.ok ? undefined : words(long.out),
    );
    await page.goto(`${base}/${repo}/mods?try=no-home-paths.ts`);
    const past = page.locator(".mod-file-try .trials").first();
    await past.waitFor({ timeout: 60_000 });
    const seen = (await past.innerText()).replace(/\s+/g, " ");
    console.log(`with a photo pushed: ${seen}`);
    check(
      "it counts what it would have refused, and says what it didn't see",
      seen.includes("It would have refused") &&
        seen.includes("It saw only part of") &&
        seen.includes("seeds.html") &&
        !seen.includes("beans.jpg") &&
        !seen.includes("couldn't try"),
      seen,
    );
    await shot("photo", true);

    step("tries one from its row");
    await page
      .locator('[id="mod-no-large-files.ts"]')
      .getByRole("link", { name: /^Try / })
      .click();
    const tried = page.locator(".mod-file-try .trials").first();
    await tried.waitFor({ timeout: 60_000 });
    console.log(`try says: ${(await tried.innerText()).replace(/\s+/g, " ")}`);
    check(
      "it says what it would have done, with nothing gone wrong",
      (await page.locator(".mod-file-try .trial-failed").count()) === 0,
    );
    await shot("tried", true);
    await page.getByLabel("How big it is, in MB").fill("2");
    await page.getByRole("button", { name: "Try it on this file" }).click();
    const small = page.locator(".made-says");
    await small.waitFor({ timeout: 60_000 });
    check(
      "a small file would go in",
      (await small.innerText()).trim() === "It would let this in",
      await small.innerText(),
    );
    await shot("made-up-row", true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto(`${base}/${repo}/mods`);
    await shot("mods-after-1440-dark", true);
  } finally {
    rmSync(folder, { recursive: true, force: true });
    if (key !== undefined) {
      const ended = await api("DELETE", `/user/tokens/${key}`);
      check("the key is ended", ended.status === 204, ended.status);
    }
    const gone = await api("DELETE", `/repos/${repo}`);
    check("the repository is deleted", gone.status === 204, gone.status);
  }
}
