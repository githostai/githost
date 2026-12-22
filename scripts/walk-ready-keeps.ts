// What stays under Ready for you once it's been read (githost#793): a person's question until it's answered, and an
// agent that has stopped until it runs again. Signed in as mara on the seeded team (scripts/look.ts --walk), with
// ines, a second person, writing to her. Only made-up people and words.
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

const REPO = "harbor/tides";
const LATER = "Tar the slip";
const TITLE = "Which gauge do we trust at low water?";
/** How long a notification may take to arrive or change: queues carry it. */
const WITHIN_MS = 60_000;

interface Thread {
  id: string;
  unread: boolean;
  subject: { title: string };
}

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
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
    { title: TITLE, body: "The two disagree by 4 cm." },
  );
  await send(
    "POST",
    `/api/v3/repos/${REPO}/issues/${String(issue.number)}/comments`,
    ines,
    { body: "@mara the north one reads low. Shall we go by the south one?" },
  );
  const at = `${base}/${REPO}/issues/${String(issue.number)}`;
  const ready = page.locator(".nt-ready .nt-row");
  const stopped = ready.filter({ hasText: /stopped:|used up its budget/ });
  const question = ready.filter({ hasText: TITLE });
  /** Notifications as somebody lands on it, until `holds`, or the time is up. */
  const lands = async (
    what: string,
    holds: () => Promise<boolean>,
  ): Promise<void> => {
    const from = Date.now();
    let ok = false;
    while (!ok && Date.now() - from < WITHIN_MS) {
      await page.goto(`${base}/notifications`);
      ok = await holds();
      if (!ok) await new Promise((d) => setTimeout(d, 1000));
    }
    check(what, ok, await ready.allInnerTexts());
  };
  await becomes("ines's question arrives unread", true);
  await page.goto(at);
  await becomes("opened, it's read", false);
  await lands(
    "read, it's still ready for her",
    async () => (await question.count()) === 1,
  );
  check(
    "with the words she still owes an answer",
    (await question.innerText()).includes("Shall we go by the south one?"),
    await question.innerText(),
  );
  // The newest first, whatever each line is: hers, just asked, above failures and reviews from before it.
  const times = await page.evaluate<number[]>(
    `[...document.querySelectorAll(".nt-ready .nt-row")].map((r) => Date.parse(r.querySelector("time")?.getAttribute("datetime") ?? ""))`,
  );
  check(
    "the newest comes first",
    times.length > 2 && times.every((t, i) => i === 0 || t <= times[i - 1]!),
    times,
  );
  check(
    "her question is at the top",
    (await ready.first().innerText()).includes(TITLE),
    await ready.first().innerText(),
  );
  await question.scrollIntoViewIfNeeded();
  await four("question-read");
  await page.getByRole("link", { name: "All", exact: true }).click();
  await four("all");

  // Asked something else since, she meets that first, and a plain comment on the first doesn't lift it back.
  const second = await send<{ number: number }>(
    "POST",
    `/api/v3/repos/${REPO}/issues`,
    ines,
    { title: LATER, body: "The tar is in." },
  );
  await send(
    "POST",
    `/api/v3/repos/${REPO}/issues/${String(second.number)}/comments`,
    ines,
    { body: "@mara do we close the slip while it dries?" },
  );
  await lands("asked later, it comes first", async () =>
    (await ready.first().innerText()).includes(LATER),
  );
  await send(
    "POST",
    `/api/v3/repos/${REPO}/issues/${String(issue.number)}/comments`,
    ines,
    { body: "They still disagree this morning." },
  );
  await becomes("a plain comment there makes the first unread again", true);
  await page.goto(`${base}/notifications`);
  check(
    "and it stays where it was asked",
    (await ready.first().innerText()).includes(LATER),
    await ready.first().innerText(),
  );

  await send(
    "POST",
    `/api/v3/repos/${REPO}/issues/${String(issue.number)}/comments`,
    seed.token,
    { body: "The south one. The north one stops at low water." },
  );
  await lands(
    "answered, it's gone",
    async () => (await question.count()) === 0,
  );

  // Every notice read: an agent of hers that has stopped still says so, once, with nothing to mark.
  await page.getByRole("button", { name: "Mark all read" }).click();
  await lands(
    "a stopped agent stays, by how it stands",
    async () => (await stopped.count()) > 0,
  );
  const names = await stopped.locator(".who").allInnerTexts();
  check("each once", new Set(names).size === names.length, names);
  check(
    "with nothing to mark read or done",
    (await stopped.getByRole("button").count()) === 0,
  );
  check(
    "and the button that gets it going",
    (await stopped.getByRole("link", { name: /^Fund: / }).count()) === 1 &&
      (await stopped.getByRole("link", { name: /^Start it again: / }).count()) >
        0,
    await stopped.allInnerTexts(),
  );
  await four("agents");
}
