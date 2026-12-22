// Opening an issue marks its notification read (githost#793): never one in a background tab, never what came after
// the page was drawn, and Mark as unread brings it back. Signed in as mara on the seeded team (scripts/look.ts
// --walk), with ines, a second person, writing to her. Only made-up people and words.
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

const REPO = "harbor/tides";
const TITLE = "Which gauge do we trust at low water?";
/** How long a notification may take to arrive or change: queues carry it. */
const WITHIN_MS = 60_000;

interface Thread {
  id: string;
  unread: boolean;
  subject: { title: string };
}

export default async function walk(w: Walk): Promise<void> {
  const { page, context, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const send = async <T>(
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<T> => {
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
    return (text === "" ? null : JSON.parse(text)) as T;
  };
  const unread = async (): Promise<boolean | undefined> =>
    (
      await send<Thread[]>("GET", "/api/v3/notifications?all=true", seed.token)
    ).find((t) => t.subject.title === TITLE)?.unread;
  const becomes = async (what: string, want: boolean): Promise<void> => {
    const from = Date.now();
    let is = await unread();
    while (is !== want && Date.now() - from < WITHIN_MS) {
      await new Promise((d) => setTimeout(d, 1000));
      is = await unread();
    }
    check(what, is === want, is);
  };
  const stays = async (what: string, want: boolean): Promise<void> => {
    await new Promise((d) => setTimeout(d, 4000));
    const is = await unread();
    check(what, is === want, is);
  };
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        const wide = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, wide <= 0, wide);
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  await send("PUT", "/api/admin/accounts/ines", seed.token, { token: false });
  const link = await send<{ url: string }>(
    "POST",
    "/api/admin/signin/links",
    seed.session,
    { login: "ines" },
  );
  const ines = (await signInByLink(base, link.url, "ines", "ines")).token;
  await send("PUT", "/api/admin/orgs/harbor/members/ines", seed.token, {
    role: "member",
  });
  await send("POST", "/api/v3/orgs/harbor/repos", seed.token, {
    name: "tides",
    private: true,
    auto_init: true,
  });
  await send("POST", "/api/v3/orgs/harbor/teams", seed.token, {
    name: "gauge",
  });
  await send(
    "PUT",
    "/api/v3/orgs/harbor/teams/gauge/memberships/ines",
    seed.token,
    { role: "member" },
  );
  await send(
    "PUT",
    `/api/v3/orgs/harbor/teams/gauge/repos/${REPO}`,
    seed.token,
    { permission: "push" },
  );
  // Her access through the team is a moment behind it.
  const since = Date.now();
  while (
    !(
      await fetch(`${base}/api/v3/repos/${REPO}`, {
        headers: { authorization: `Bearer ${ines}` },
      })
    ).ok &&
    Date.now() - since < WITHIN_MS
  )
    await new Promise((d) => setTimeout(d, 1000));
  const issue = await send<{ number: number }>(
    "POST",
    `/api/v3/repos/${REPO}/issues`,
    ines,
    { title: TITLE, body: "@mara the two disagree by 4 cm. Which one?" },
  );
  const at = `${base}/${REPO}/issues/${String(issue.number)}`;
  await becomes("ines's mention arrives unread", true);

  // A tab in the background: the page says it's hidden until it's turned to.
  const behind = await context.newPage();
  await behind.addInitScript(
    `(() => { let hidden = true;
      Object.defineProperty(document, "visibilityState", { get: () => hidden ? "hidden" : "visible" });
      window.turnTo = () => { hidden = false; document.dispatchEvent(new Event("visibilitychange")); }; })()`,
  );
  await behind.goto(at);
  await stays("a tab in the background doesn't read it", true);
  // Something new, before anybody turns to that tab.
  await send(
    "POST",
    `/api/v3/repos/${REPO}/issues/${String(issue.number)}/comments`,
    ines,
    { body: "@mara and the north one stopped at noon." },
  );
  await new Promise((d) => setTimeout(d, 5000));
  await behind.evaluate("window.turnTo()");
  await stays("what came after the page was drawn stays unread", true);
  await behind.close();

  await page.goto(at);
  await becomes("opened and looked at, it's read", false);
  // Changed their mind on the page itself: unread again, and still so once the page is closed.
  await page.getByRole("button", { name: "Mark as unread" }).click();
  await page.getByText("Unread again in your notifications.").waitFor();
  await page.locator("#side-notify").scrollIntoViewIfNeeded();
  await four("on-its-page-kept");
  await page.goto(`${base}/notifications?view=all`);
  await stays("marked unread on its page, closing it leaves it so", true);
  await page.goto(at);
  const offered = page.getByRole("button", { name: "Mark as unread" });
  await offered.waitFor();
  await offered.scrollIntoViewIfNeeded();
  await four("on-its-page");
  await becomes("opened again, it's read again", false);
  await page.goto(`${base}/notifications?view=all`);
  const row = page.locator(".nt-row").filter({ hasText: TITLE }).first();
  await row.scrollIntoViewIfNeeded();
  await four("read");
  await row.getByRole("button", { name: /^Mark as unread/ }).click();
  await page.getByText(`Marked “${TITLE}” unread.`).first().waitFor();
  await becomes("Mark as unread brings it back", true);
  await four("unread-again");
}
