// Somebody without triage files from a public repository's templates (githost#711): ines, who has nothing
// in harbor, on harbor/reports. The template's labels and assignee are set in the template's name, and a
// label she adds to the post herself isn't. Only made-up people and organizations.
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

const REPO = "harbor/reports";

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
  await send("POST", "/api/v3/orgs/harbor/repos", {
    name: "reports",
    description: "Tell the harbor what's wrong.",
    private: false,
  });
  const put = (path: string, text: string) =>
    send("PUT", `/api/v3/repos/${REPO}/contents/${path}`, {
      message: `Add ${path}`,
      content: Buffer.from(text).toString("base64"),
    });
  await put("README.md", "# reports\n");
  for (const [name, color] of [
    ["bug", "d73a4a"],
    ["dock", "0e8a16"],
    ["urgent", "b60205"],
  ] as const)
    await send("POST", `/api/v3/repos/${REPO}/labels`, { name, color });
  const T = ".github/ISSUE_TEMPLATE/";
  await put(
    T + "light.md",
    `---\nname: A light is out\nabout: A buoy or a pier lamp\nlabels: bug, dock, nowhere\nassignees: ${me}, theo\n---\nWhich light?\n`,
  );
  await put(
    T + "plank.yml",
    "name: A loose plank\ndescription: On a pier\nlabels: [dock]\nbody:\n  - type: input\n    attributes:\n      label: Which pier?\n",
  );
  await send("PUT", "/api/admin/accounts/ines", { token: false });
  await send("PUT", "/api/admin/accounts/theo", { token: false });
  const link = (await send(
    "POST",
    "/api/admin/signin/links",
    { login: "ines" },
    seed.session,
  )) as { readonly url: string };
  const ines = await signInByLink(base, link.url, "ines", "ines");
  await page
    .context()
    .addCookies([{ name: "githost_session", value: ines.session, url: base }]);

  const looks = async (name: string): Promise<void> => {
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
      await shot(`${name}-${String(width)}-${colorScheme}`, true);
    }
  };
  const words = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const opened = async (): Promise<{
    readonly user: { readonly login: string };
    readonly labels: readonly { readonly name: string }[];
    readonly assignees: readonly { readonly login: string }[];
  }> => {
    await page.waitForURL(/\/issues\/\d+/);
    const n = /\/issues\/(\d+)/.exec(page.url())?.[1] ?? "";
    return (await send("GET", `/api/v3/repos/${REPO}/issues/${n}`)) as Awaited<
      ReturnType<typeof opened>
    >;
  };
  const named = (l: readonly { readonly name: string }[]): string =>
    l
      .map((x) => x.name)
      .sort()
      .join(",");

  await page.goto(`${base}/${REPO}/issues/new?template=light.md`);
  const form = await words();
  check(
    "the form says what the template sets",
    /A light is out template sets this issue's labels and assignees\./.test(
      form,
    ),
    form.slice(0, 900),
  );
  await looks("reader-form");
  await page.locator("#title").fill("The lamp on pier 4");
  // A label of her own, put into the post by hand.
  await page.evaluate(
    "(() => { const i = document.createElement('input'); i.type = 'hidden'; i.name = 'label'; i.value = 'urgent'; document.querySelector('form.new-issue').append(i); })()",
  );
  await page.getByRole("button", { name: "Open issue" }).click();
  const light = await opened();
  check("ines filed it", light.user.login === "ines", light.user.login);
  check(
    "it has the template's labels, and neither hers nor one that isn't here",
    named(light.labels) === "bug,dock",
    named(light.labels),
  );
  check(
    "it's assigned to whom the template names and may be",
    light.assignees.map((a) => a.login).join(",") === me,
    light.assignees.map((a) => a.login).join(","),
  );
  await page.reload();
  const said = await words();
  check(
    "the timeline says the template did it",
    /The A light is out template added the bug label/.test(said) &&
      new RegExp(`The A light is out template assigned ${me}`).test(said) &&
      !/ines added the/.test(said) &&
      !/You added the/.test(said),
    said.slice(0, 1500),
  );
  await looks("reader-issue");

  await page.goto(`${base}/${REPO}/issues/new?template=plank.yml`);
  await page.locator("#title").fill("Pier 2, third plank");
  await page.getByLabel("Which pier?").fill("Pier 2");
  await page.getByRole("button", { name: "Open issue" }).click();
  const plank = await opened();
  check(
    "a form's labels are set too",
    named(plank.labels) === "dock",
    named(plank.labels),
  );
  await page.goto(`${base}/${REPO}/issues/new?blank=1`);
  await page.locator("#title").fill("Just asking");
  await page.getByRole("button", { name: "Open issue" }).click();
  const blank = await opened();
  check(
    "a blank issue has none",
    blank.labels.length === 0 && blank.assignees.length === 0,
  );

  // Whom the template assigned hears it from the template, on an issue ines filed; read or not.
  await page
    .context()
    .addCookies([{ name: "githost_session", value: seed.session, url: base }]);
  const row = page.locator(".nt-row", { hasText: "The lamp on pier 4" });
  for (let left = 30; left > 0; left--) {
    await page.goto(`${base}/notifications`);
    if ((await row.count()) > 0) break;
    await page.waitForTimeout(3_000);
  }
  const heard = async (): Promise<string> =>
    (await row.first().innerText()).replace(/\s+/g, " ");
  const assigned =
    /The A light is out template assigned you to The lamp on pier 4.*Filed by ines/;
  const unread = await heard();
  check("her notification names the template", assigned.test(unread), unread);
  await looks("reader-notified");
  await row.first().getByRole("button", { name: "Mark as read" }).click();
  // Read, it leaves Unread, and All keeps it.
  await row.first().waitFor({ state: "detached" });
  await page.goto(`${base}/notifications?view=all`);
  const after = await heard();
  check(
    "and still does once read",
    /A light is out template/.test(after),
    after,
  );
  await shot("reader-read-1440-light", true);
}
