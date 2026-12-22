// Starting a repository with files already in it (githost#767): a README, a .gitignore and a license from
// /new, a template from its own page and by its name, a private one into a public repository, a copy that
// can't be made and what's offered then, and what somebody else sees. Only made-up people and organizations.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

export const minutes = 15;

const STARTER = "harbor/starter-for-new-harbor-services";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const send = async (
    method: string,
    path: string,
    body?: unknown,
    token = seed.token,
  ): Promise<unknown> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return text === "" ? undefined : (JSON.parse(text) as unknown);
  };
  const me = ((await send("GET", "/api/v3/user")) as { login: string }).login;
  const make = async (
    name: string,
    priv: boolean,
    files: Readonly<Record<string, string>>,
  ): Promise<void> => {
    await send("POST", "/api/v3/orgs/harbor/repos", {
      name,
      description: "What every new service here starts with.",
      private: priv,
    });
    for (const [path, text] of Object.entries(files))
      await send("PUT", `/api/v3/repos/harbor/${name}/contents/${path}`, {
        message: `Add ${path}`,
        content: Buffer.from(text).toString("base64"),
      });
  };
  const words = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const looks = async (name: string, full = true): Promise<void> => {
    for (const [width, colorScheme] of [
      [1440, "light"],
      [1440, "dark"],
      [390, "light"],
      [390, "dark"],
    ] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      check(
        `${name} fits ${String(width)}`,
        await page.evaluate<boolean>(
          "document.documentElement.scrollWidth <= document.documentElement.clientWidth",
        ),
      );
      await shot(`${name}-${String(width)}-${colorScheme}`, full);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const create = page.getByRole("button", { name: "Create repository" });
  const fold = page.locator("details.form-more summary");
  /** The new repository's page once its files are there. */
  const arrived = async (): Promise<boolean> =>
    page
      .locator("main", { hasText: "Start here" })
      .waitFor({ timeout: 90_000 })
      .then(
        () => true,
        () => false,
      );

  await make("starter-for-new-harbor-services", false, {
    "README.md":
      "# Starter\n\nStart here: rename the service in `service.json`.\n",
    "service.json": '{ "name": "starter" }\n',
    "src/index.ts": 'export const ready = "yes";\n',
  });
  await make("closed-starter", true, {
    "README.md": "# Closed starter\n\nStart here.\n",
  });

  // An empty repository asks no more of anyone than before.
  await page.goto(`${base}/new`);
  check(
    "the three choices are one closed line",
    !(await page.locator("#repo-license").isVisible()) &&
      (await fold.innerText()) ===
        "Start from a template, a license or a .gitignore",
  );
  await looks("new");
  await fold.click();
  await looks("new-open");
  await page.locator("#repo-template").fill(STARTER);
  check(
    "a template named, the other three go and every branch is offered",
    !(await page.locator("#repo-license").isVisible()) &&
      (await page.getByLabel("Copy every branch").isVisible()),
  );
  await shot("new-typed-1440-light", true);
  await page.locator("#repo-template").fill("");

  // A README, a .gitignore and a license, as one first commit.
  await page.locator("#repo-name").fill("with-files");
  await page.locator("#repo-description").fill("Counts the boats.");
  await page.getByLabel("Add a README").check();
  await page.locator("#repo-gitignore").selectOption("Node");
  await page.locator("#repo-license").selectOption("mit");
  await create.click();
  await page.waitForURL(`${base}/${me}/with-files`);
  const made = await words();
  check(
    "the README is there at once",
    /Counts the boats\./.test(made) && !/couldn't/.test(made),
    made.slice(0, 600),
  );
  const root = (await send(
    "GET",
    `/api/v3/repos/${me}/with-files/contents/`,
  )) as readonly { readonly name: string }[];
  check(
    "with its license and its .gitignore, and nothing else",
    root
      .map((f) => f.name)
      .sort()
      .join(",") === ".gitignore,LICENSE,README.md",
    root.map((f) => f.name),
  );
  await shot("files-made-1440-light", true);

  // Refused, what was chosen is still there, and in sight.
  await page.goto(`${base}/new`);
  await fold.click();
  await page.locator("#repo-name").fill("with-files");
  await page.locator("#repo-license").selectOption("apache-2.0");
  await create.click();
  await page.locator(".flash").first().waitFor();
  check(
    "a name that's taken keeps the license, in sight",
    (await page.locator("#repo-license").inputValue()) === "apache-2.0" &&
      (await page.locator("#repo-license").isVisible()),
    await page.locator(".flash").first().innerText(),
  );
  await shot("refused-1440-light", true);

  // The setting.
  await page.goto(`${base}/${STARTER}/settings`);
  await page.getByLabel("Template repository").check();
  await page.locator('button[value="template"]').click();
  const set = await words();
  check("the setting says what it did", /is a template\./.test(set));
  await page.locator("#template-h").scrollIntoViewIfNeeded();
  await looks("setting", false);
  await send("PATCH", "/api/v3/repos/harbor/closed-starter", {
    is_template: true,
  });

  // From the template's own page.
  await page.goto(`${base}/${STARTER}`);
  await looks("template", false);
  await page.goto(`${base}/${STARTER}/tree/main`);
  await looks("template-code", false);
  await page.getByRole("link", { name: "Use this template" }).click();
  await page.waitForURL(/\/new\?/);
  check(
    "the form names the template",
    /From the template harbor\/starter-for-new-harbor-services · Start empty instead/.test(
      await words(),
    ),
  );
  await looks("from-template");
  await page.locator("#repo-name").fill("from-starter");
  await page.locator('input[value="public"]').check();
  await create.click();
  await page.waitForURL(`${base}/${me}/from-starter`);
  check("its files arrive, with no press", await arrived(), await words());
  const commits = (await send(
    "GET",
    `/api/v3/repos/${me}/from-starter/commits`,
  )) as readonly unknown[];
  check("as one commit", commits.length === 1, commits.length);

  // A private template into a public repository, by its name.
  await page.goto(`${base}/new`);
  await fold.click();
  check(
    "it's not offered under another owner's name, and can be typed",
    (await page.locator("#repo-templates option").count()) === 0,
  );
  await page.locator("#repo-template").fill("harbor/closed-starter");
  await page.locator("#repo-name").fill("opened");
  await page.locator('input[value="public"]').check();
  await create.click();
  await page.locator(".flash").first().waitFor();
  const told = await words();
  check(
    "it's said before anything is made",
    /Not created yet\. harbor\/closed-starter is private, and in a public repository anyone could read/.test(
      told,
    ),
    told.slice(0, 500),
  );
  await looks("closed-to-public");
  await page.locator('input[value="private"]').check();
  check(
    "Private chosen, the warning beside it goes",
    !(await page.locator(".nr-closed").isVisible()),
  );
  await create.click();
  await page.waitForURL(`${base}/${me}/opened`);
  check("and it's made", await arrived(), await words());
  await page.goto(`${base}/new?owner=harbor`);
  check(
    "harbor's templates are offered under harbor",
    (await page.locator("#repo-templates option").count()) === 2,
  );
  await page.goto(`${base}/new?template_owner=harbor&template_name=nowhere`);
  check(
    "a template that isn't there is said, with the form still usable",
    /There's no template harbor\/nowhere that you can use\./.test(
      await words(),
    ),
  );
  await shot("no-template-1440-light", true);

  // One large enough to be seen on its way.
  await make("heavy-starter", false, {
    "README.md": "# Heavy\n\nStart here.\n",
  });
  const dir = mkdtempSync(join(tmpdir(), "heavy-"));
  try {
    const git = (...args: readonly string[]): void => {
      execFileSync("git", args, { cwd: dir, stdio: "ignore" });
    };
    const url = `${base.replace("://", `://${me}:${seed.token}@`)}/harbor/heavy-starter.git`;
    git("clone", url, ".");
    for (let d = 0; d < 60; d++) {
      mkdirSync(join(dir, `d${String(d)}`));
      for (let f = 0; f < 40; f++)
        writeFileSync(
          join(dir, `d${String(d)}`, `f${String(f)}`),
          randomBytes(24_000),
        );
    }
    git("add", "-A");
    git("-c", "user.name=mara", "-c", "user.email=mara@harbor.example", "commit", "-m", "Charts"); // prettier-ignore
    git("push", "origin", "HEAD:main");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  await send("PATCH", "/api/v3/repos/harbor/heavy-starter", {
    is_template: true,
  });
  await page.goto(
    `${base}/new?template_owner=harbor&template_name=heavy-starter`,
  );
  await page.locator("#repo-name").fill("on-its-way");
  await create.click();
  await page.waitForURL(`${base}/${me}/on-its-way`);
  const coming = await words();
  check(
    "it says the files are being copied",
    /Copying the files from harbor\/heavy-starter/.test(coming),
    coming.slice(0, 500),
  );
  await shot("copying-1440-light", true);
  await page.setViewportSize({ width: 390, height: 900 });
  await page.emulateMedia({ colorScheme: "dark" });
  await shot("copying-390-dark", true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  check("and shows them by itself", await arrived(), await words());

  // A copy that can't be made: a workflow in the template, and a token that may not write one.
  await send(
    "PUT",
    "/api/v3/repos/harbor/closed-starter/contents/.github/workflows/ci.yml",
    {
      message: "Add ci",
      content: Buffer.from("on: push\njobs: {}\n").toString("base64"),
    },
  );
  const narrow = (await send(
    "POST",
    "/api/v3/user/tokens",
    {
      name: "no workflows",
      permissions: {
        contents: "write",
        administration: "write",
        metadata: "read",
      },
      repositories: "all",
    },
    seed.session,
  )) as { readonly token: string };
  await send(
    "POST",
    "/api/v3/repos/harbor/closed-starter/generate",
    { name: "stopped", private: false },
    narrow.token,
  );
  const failed = page.getByRole("button", { name: "Try again" });
  for (let left = 30; left > 0; left--) {
    await page.goto(`${base}/${me}/stopped`);
    if ((await failed.count()) > 0) break;
    await page.waitForTimeout(2_000);
  }
  check(
    "it says why its files didn't come",
    /The files from harbor\/closed-starter couldn't be copied/.test(
      await words(),
    ),
    (await words()).slice(0, 700),
  );
  await looks("failed");

  // Somebody else sees an empty repository, and no template's name.
  await send("PUT", "/api/admin/accounts/ines", { token: false });
  const link = (await send(
    "POST",
    "/api/admin/signin/links",
    { login: "ines" },
    seed.session,
  )) as { readonly url: string };
  const ines = await signInByLink(base, link.url, "ines", "ines");
  const as = (session: string) =>
    page
      .context()
      .addCookies([{ name: "githost_session", value: session, url: base }]);
  await as(ines.session);
  await page.goto(`${base}/${me}/stopped`);
  const others = await words();
  check(
    "a stranger isn't told of the template",
    !/closed-starter|Try again|copied/.test(others),
    others.slice(0, 500),
  );
  await shot("stranger-1440-light", true);
  await page.goto(
    `${base}/new?template_owner=harbor&template_name=closed-starter`,
  );
  check(
    "a private template reads to them as none",
    /There's no template harbor\/closed-starter that you can use\./.test(
      await words(),
    ),
  );
  await as(seed.session);

  // Tried again by somebody who may, it comes.
  await page.goto(`${base}/${me}/stopped`);
  await failed.click();
  await page.waitForURL(`${base}/${me}/stopped`);
  check("tried again, the files come", await arrived(), await words());

  // Its template gone, trying again says so, and starting empty is still there.
  await send(
    "POST",
    "/api/v3/repos/harbor/closed-starter/generate",
    { name: "emptied" },
    narrow.token,
  );
  for (let left = 30; left > 0; left--) {
    await page.goto(`${base}/${me}/emptied`);
    if ((await failed.count()) > 0) break;
    await page.waitForTimeout(2_000);
  }
  await send("PATCH", "/api/v3/repos/harbor/closed-starter", {
    is_template: false,
  });
  await failed.click();
  await page.locator(".flash").first().waitFor();
  check(
    "a template that's no longer one says so",
    /isn't a template/.test(await words()),
    (await words()).slice(0, 500),
  );
  await shot("again-refused-1440-light", true);
  await page.getByRole("button", { name: "Start empty" }).click();
  await page.locator("#start-h").waitFor();
  check(
    "started empty, it's an ordinary empty repository",
    !/closed-starter/.test(await words()),
  );

  // Signed out, the button leads through signing in and back.
  await page.context().clearCookies();
  await page.goto(`${base}/${STARTER}`);
  await page.getByRole("link", { name: "Use this template" }).click();
  check(
    "a visitor signs in on the way",
    page.url().includes("/signin?next=") &&
      decodeURIComponent(page.url()).includes(
        "template_name=starter-for-new-harbor-services",
      ),
    page.url(),
  );
}
