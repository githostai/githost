// Finding mods from a new repository's own page (githost#881): its Overview says there are none and leads to them, a card
// opens wherever it's pressed, one about what somebody outside does says that nobody can here, and once there are some,
// each row says what its last run did: a push it refused, in the mod's own words. One that's here isn't offered again.
//
//   node scripts/look.ts --walk scripts/walk-find-mods.ts
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const four = async (name: string, path: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.goto(base + path);
        await page.waitForTimeout(1500);
        const wide = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, wide <= 0, wide);
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
    await page.emulateMedia({ colorScheme: "light" });
  };
  const made = await fetch(`${base}/api/v3/orgs/harbor/repos`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${seed.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ name: "find-mods", private: true, auto_init: true }),
  });
  const { full_name: name } = (await made.json()) as { full_name: string };
  check("a new repository is made", made.status === 201, made.status);

  await four("overview", `/${name}`);
  const box = page.locator("section", {
    has: page.locator("#mods-here-h"),
  });
  check(
    "its Overview says there are no mods yet",
    (await box.innerText()).includes("None yet"),
  );
  await box.getByRole("link", { name: "Add a mod" }).click();
  await page.waitForURL(`**/${name}/mods`);
  await four("cards", `/${name}/mods`);
  // Low on the card, on its last line, where there's no title.
  const card = page.locator(".mod-card", { hasText: "Hear about issues" });
  const at = await card.boundingBox();
  await card.click({
    position: { x: 40, y: Math.max((at?.height ?? 20) - 8, 1) },
  });
  await page.waitForURL("**/mods/unanswered-issues");
  check(
    "a mod about somebody outside says that nobody can here",
    (await page.locator(".offer-facts").innerText()).includes(
      "This repository is private",
    ),
  );
  await four("private", `/${name}/mods/unanswered-issues`);

  // Tried on something made up before it's added: filled in with what it refuses, then with what it lets in.
  const tryIt = async (path: string, field: string, value: string) => {
    await page.getByLabel("The file's name").fill(path);
    await page.getByLabel(field).fill(value);
    await page.getByRole("button", { name: "Try it on this file" }).click();
    const says = page.locator(".made-says");
    await says.waitFor({ timeout: 60_000 });
    return (await says.innerText()).replace(/\s+/g, " ");
  };
  await page.setViewportSize({ width: 390, height: 844 });
  for (const mod of ["no-large-files", "no-home-paths"]) {
    await page.goto(`${base}/${name}/mods/${mod}`);
    await page.getByText("Try it on a file you make up").click();
    await page.getByRole("button", { name: "Try it on this file" }).click();
    const says = page.locator(".made-says");
    await says.waitFor({ timeout: 60_000 });
    check(
      `${mod} refuses what it comes filled in with`,
      (await says.innerText()).startsWith("It would refuse this"),
      await says.innerText(),
    );
    await shot(`made-up-${mod}-390-light`, true);
  }
  const fine = await tryIt(
    "notes/setup.md",
    "What's in it",
    "Start it with ./run.sh",
  );
  check(
    "a file without a path would go in",
    fine === "It would let this in",
    fine,
  );

  // Added from its page, "Keep large files out" refuses a push, and its row says what it said.
  await four("offer", `/${name}/mods/no-large-files`);
  await page.goto(`${base}/${name}/mods/no-large-files`);
  await page.getByRole("button", { name: "Add this mod" }).click();
  await page.waitForURL(`**/${name}/mods?**`);
  await four("overview-one", `/${name}`);
  check(
    "the Overview calls the mod by its title",
    (await box.innerText()).includes("Keep large files out"),
  );
  /** `login` pushes a file with git, of 12 MB unless `size` says: whether it was refused. */
  const pushes = (
    login: string,
    token: string,
    size = 12 * 1024 * 1024,
  ): boolean => {
    const dir = mkdtempSync(join(tmpdir(), "find-mods-"));
    const git = (...args: string[]): string =>
      execFileSync("git", ["-C", dir, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
    try {
      try {
        const url = `${base}/${name}.git`.replace(
          "://",
          `://${encodeURIComponent(login)}:${token}@`,
        );
        git("clone", "-q", url, ".");
        writeFileSync(join(dir, "tides.bin"), randomBytes(size));
        git("add", "tides.bin");
        const who = ["-c", "user.name=tides", "-c", "user.email=t@example.com"];
        git(...who, "commit", "-q", "-m", "Add the tides");
      } catch {
        // Its own words hold the address, and so the token.
        throw new Error("git couldn't clone the repository or commit there");
      }
      try {
        git("push", "-q", "origin", "HEAD");
        return false;
      } catch {
        return true;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const rowSays = async (): Promise<string> => {
    await page.goto(`${base}/${name}/mods`);
    return await page.locator(".mod-file").first().innerText();
  };
  check("her push with a 12 MB file is refused", pushes("mara", seed.token));
  const hers = await rowSays();
  check(
    "its row says that it refused a push, and what she was told",
    /refused/i.test(hers) && hers.includes("You were told: tides.bin"),
    hers,
  );
  // The same on the page, from a phone: it's told without git's words.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${base}/${name}/upload`);
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles({
      name: "video.bin",
      mimeType: "application/octet-stream",
      buffer: randomBytes(11_500_000),
    });
  await page
    .getByRole("button", { name: /^Commit/ })
    .first()
    .click();
  const told = page.locator(".flash", { hasText: "Not committed" });
  await told.waitFor({ timeout: 60_000 });
  const words = await told.innerText();
  check(
    "a page's refusal names the mod by its title",
    words.includes("The mod “Keep large files out” refused it: video.bin is") &&
      !words.includes("refs/heads"),
    words,
  );
  await shot("upload-refused-390-light", true);
  // An agent's, which she may want to help: the row says which.
  const agent = "harbor/routes-tests";
  const added = await fetch(
    `${base}/api/v3/repos/${name}/collaborators/${encodeURIComponent(agent)}`,
    {
      method: "PUT",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ permission: "push" }),
    },
  );
  // 201 would only have invited it.
  check("an agent may push there", added.status === 204, added.status);
  check("its push is refused too", pushes(agent, seed.agents[agent] ?? ""));
  const its = await rowSays();
  check(
    "the row names the agent that was refused",
    its.includes(`${agent} was told: tides.bin`),
    its,
  );
  await four("refused", `/${name}/mods`);
  check("a small push goes in after it", !pushes("mara", seed.token, 2000));
  const later = await rowSays();
  check(
    "the row still says what it last refused",
    /last let a push through/i.test(later) &&
      /Refused a push .*\. harbor\/routes-tests was told: tides\.bin/.test(
        later.replace(/\s+/g, " "),
      ),
    later,
  );
  await four("kept", `/${name}/mods`);
  // From its row, and what's typed wrong is said beside its field.
  await page.goto(`${base}/${name}/mods?try=no-large-files.ts`);
  const small = await tryIt("map.png", "How big it is, in MB", "2");
  check("a small file would go in", small === "It would let this in", small);
  await shot("made-up-row-390-light", true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "dark" });
  await shot("made-up-row-1440-dark", true);
  await page.emulateMedia({ colorScheme: "light" });
  await page.getByLabel("How big it is, in MB").fill("big");
  await page.getByRole("button", { name: "Try it on this file" }).click();
  check(
    "a size that's no number is asked for again",
    (await page.locator("#made-megabytes-why").innerText()).includes(
      "a number of MB",
    ),
  );
  await four("already", `/${name}/mods/no-large-files`);
  check(
    "a mod that's here isn't offered again",
    (await page.getByRole("button", { name: "Add this mod" }).count()) === 0 &&
      (await page.locator("main").innerText()).includes("has this mod already"),
  );
  await four("rows", "/harbor/host/mods");
  console.log(
    "rows say: " +
      (await page.locator(".mod-facts").allInnerTexts())
        .join(" | ")
        .replace(/\s+/g, " "),
  );
}
